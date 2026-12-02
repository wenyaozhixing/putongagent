#!/usr/bin/env node
/**
 * webcli — search and read websites through the browser you are already logged
 * into, and answer in a shape that costs an agent almost nothing.
 *
 * Zero dependencies: Node's http/fetch plus ~130 lines of WebSocket server.
 * The browser bridge is the ChatBrowser/OpenCLI-style extension already
 * installed in Chrome; this CLI only speaks its protocol.
 *
 *   webcli search "关键词" [--site bing] [--limit 5] [--fast] [--bind]
 *   webcli read <url>            (--current to read the bound tab)
 *   webcli open <url>
 *   webcli eval "<js>"
 *   webcli type "文字" --into "#kw"
 *   webcli sites | doctor | init <site>/<command> | validate <site>
 *   webcli daemon start|stop|status|takeover
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { paths, resolvePort } from "./lib/constants.mjs";
import { bind, cdp, daemonPid, ensureDaemon, evalJson, navigate, releaseTab, status, stopDaemon, tabs } from "./lib/transport.mjs";
import { humanScroll, humanType, pressEnter, sleep, warmFocus } from "./lib/humanize.mjs";
import { GENERIC_RESULTS, LIMIT_TOKEN, MAIN_TEXT } from "./lib/extract.mjs";
import { builtinByName, builtinSites } from "./adapters/builtin.mjs";

const opts = parseArgs(process.argv.slice(2));
const [cmd, ...rest] = opts._;
/**
 * Commands that drive a bridge tab. They get a tab from the extension even when
 * this file never calls `tabs("new")`: leasing a `browser` surface makes the
 * extension create one for the session (or adopt an existing one). So cleanup
 * cannot be gated on "did we open it" — 2026-12-01 three runs of `search` grew
 * the automation window 5→8 tabs that way, one renderer process each.
 */
const LEASE_COMMANDS = new Set(["search", "s", "read", "open", "eval", "type"]);

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        out[key] = next;
        i++;
      } else {
        out[key] = true;
      }
    } else {
      out._.push(arg);
    }
  }
  return out;
}

const flag = (name) => opts[name] === true || opts[name] === "true";
const num = (name, fallback) => {
  const value = Number(opts[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

// `--human` drives a focused window so keystrokes land (a window the bridge
// opened earlier stays behind and silently drops them).
//
// The name must be **stable**: it used to be `webcli-<random>` per run, and
// because the bridge keeps one automation window and gives every session its
// own tab, each covered run left another tab behind — the window reached 11
// tabs, one renderer process each (2026-12-01, machine got slow). A reused
// session name reuses its tab, so the foreground guarantee comes from
// `ensureLiveTab` activating that tab, not from a brand-new lease.
const HUMAN_SESSION = "webcli-human";
const session = opts.session || (flag("bind") ? "user" : flag("human") ? HUMAN_SESSION : "webcli");
const base = {
  session,
  surface: "browser",
  ...(flag("bg") ? { windowMode: "background" } : { windowMode: "foreground" }),
};

/* ── adapters ───────────────────────────────────────────────────────── */

async function loadUserAdapter(site) {
  const dir = path.join(paths.clis, site);
  if (!existsSync(dir)) return null;
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".mjs") && !file.endsWith(".js")) continue;
    const mod = await import(pathToFileURL(path.join(dir, file)).href);
    if (mod.default) return { ...mod.default, site, source: path.join(dir, file) };
  }
  return null;
}

async function resolveAdapter(site) {
  const user = await loadUserAdapter(site);
  if (user) return user;
  const builtin = builtinByName.get(site);
  if (!builtin) {
    const known = builtinSites.map((s) => s.site).join(", ");
    throw new Error(`unknown site "${site}". Built-in: ${known}. Create one: webcli init ${site}/search`);
  }
  return builtin;
}

function pickEngine(query) {
  if (opts.site) return opts.site;
  // Baidu blocks unknown sessions fast; Bing answers anonymous queries reliably.
  return process.env.WEBCLI_ENGINE || "bing";
}

/* ── page helpers ───────────────────────────────────────────────────── */

const CAPTCHA_MARK = `
(() => {
  const href = location.href;
  const text = (document.body?.innerText || "").slice(0, 2000);
  if (/wappass\\.baidu\\.com|punish|verify|captcha|challenge/i.test(href)) return "captcha";
  if (/安全验证|请输入验证码|拖动左侧滑块|unusual traffic|verify you are human/i.test(text)) return "captcha";
  return "";
})()`;

/**
 * Make sure the session's tab is a visible, active tab before driving it.
 *
 * A tab the bridge left in a hidden window throttles timers and silently drops
 * keystrokes: GitHub's load event arrived 13s late, and typed characters never
 * appeared at all. Opening one active tab fixes both for the rest of the run.
 */
async function ensureLiveTab(ctx, seedUrl) {
  const state = await evalJson("({ vis: document.visibilityState, focus: document.hasFocus() })", ctx).catch(() => null);
  if (state?.vis === "visible") return { reused: true, opened: false, focus: state.focus };
  // Its own tab exists but is behind another one: bring that tab to the front
  // instead of opening a second one (the old code grew the window by a tab per
  // hidden run). `tabs select` picks this session's leased tab.
  try {
    await tabs("select", { ...ctx, index: 0 });
    const again = await evalJson("({ vis: document.visibilityState, focus: document.hasFocus() })", ctx).catch(() => null);
    if (again?.vis === "visible") return { reused: true, activated: true, focus: again.focus };
  } catch {
    /* no leased tab yet, or the bridge refused — fall through to a new tab */
  }
  try {
    await tabs("new", { ...ctx, url: seedUrl });
    return { reused: false, opened: true, seed: seedUrl };
  } catch {
    return { reused: false, opened: false };
  }
}

/**
 * Navigate without waiting for the whole page to finish loading.
 *
 * `navigate` resolves on the load event, and a search page's load event can be
 * 15s behind its results (GitHub: 6-16s, mostly analytics). The results marker
 * polled right after is the honest signal, so a slow load is not an error.
 */
async function goto(url, ctx) {
  const started = Date.now();
  try {
    const out = await navigate(url, ctx, { timeout: num("nav", 4) });
    if (flag("verbose")) process.stderr.write(`nav ok ${Date.now() - started}ms ${url.slice(0, 40)}\n`);
    return out;
  } catch (error) {
    if (flag("verbose")) process.stderr.write(`nav fail ${Date.now() - started}ms ${error.errorCode ?? error.message}\n`);
    return null;
  }
}

/**
 * Wait until results exist *and have stopped growing* — a single match usually
 * means the page is still streaming the rest of the list.
 */
async function waitForSelector(selector, { timeoutMs = 15_000, every = 250, settleMs = 400 } = {}) {
  const sel = JSON.stringify(selector);
  const deadline = Date.now() + timeoutMs;
  let last = -1;
  let stableSince = 0;
  while (Date.now() < deadline) {
    const nodes = await evalJson(`document.querySelectorAll(${sel}).length`, base);
    const count = Number(nodes) || 0;
    if (count > 0) {
      if (count === last) {
        if (Date.now() - stableSince >= settleMs) return { found: true, nodes: count };
      } else {
        last = count;
        stableSince = Date.now();
      }
    }
    await sleep(every);
  }
  return last > 0 ? { found: true, nodes: last } : null;
}

async function ensureCaptchaFree(stage) {
  const mark = await evalJson(CAPTCHA_MARK, base);
  if (mark === "captcha") {
    const error = new Error(`${stage}: 命中人机验证（滑块/安全验证），需要人在浏览器里过一次再重试`);
    error.errorCode = "captcha";
    throw error;
  }
}

/**
 * Bing wraps outbound links as /ck/a?u=a1<base64url>; unwrap to the real target.
 */
function unwrapRedirect(url) {
  if (!/\/ck\/a/.test(url)) return url;
  try {
    const u = new URL(url).searchParams.get("u") || "";
    if (!u.startsWith("a1")) return url;
    const real = Buffer.from(u.slice(2).replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    return /^https?:/.test(real) ? real : url;
  } catch {
    return url;
  }
}

/**
 * Trim the furniture a results page puts around its snippet: Bing prefixes a cite
 * line with a 翻译此结果 affordance, Baidu appends 快照 and ad labels.
 */
function cleanSnippet(value, max) {
  let text = String(value ?? "").replace(/\s+/g, " ").trim();
  const marker = text.indexOf("翻译此结果");
  if (marker >= 0) text = text.slice(marker + "翻译此结果".length).trim();
  return text.replace(/^(网页快照|百度快照)\s*/, "").slice(0, max);
}

/** Click trackers and dead-end wrappers that never resolve to a real page. */
const JUNK_URL = /baidu\.php\?|nourl\.|\/ck\/a\?|javascript:/;

function normalizeResults(rows, { limit, snippetChars }) {
  const seen = new Set();
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const url = unwrapRedirect(String(row?.url ?? "").trim());
    const title = String(row?.title ?? "").replace(/\s+/g, " ").trim();
    if (!/^https?:/.test(url) || !title || JUNK_URL.test(url)) continue;
    const key = url;
    if (seen.has(key)) continue;
    seen.add(key);
    const snippet = cleanSnippet(row?.snippet, snippetChars);
    out.push({ title, url, snippet });
    if (out.length >= limit) break;
  }
  return out;
}

function cacheKey(site, query, limit) {
  return `${site}-${limit}-${Buffer.from(query).toString("base64url").slice(0, 48)}.json`;
}

function readCache(file, ttlMs) {
  try {
    const full = path.join(paths.cache, file);
    if (!existsSync(full)) return null;
    if (Date.now() - statSync(full).mtimeMs > ttlMs) return null;
    return JSON.parse(readFileSync(full, "utf8"));
  } catch {
    return null;
  }
}

function writeCache(file, data) {
  try {
    mkdirSync(paths.cache, { recursive: true });
    writeFileSync(path.join(paths.cache, file), JSON.stringify(data));
  } catch {
    /* cache is optional */
  }
}

/* ── commands ───────────────────────────────────────────────────────── */

async function cmdSearch(query) {
  if (!query) throw new Error('usage: webcli search "关键词" [--site bing]');
  const site = pickEngine(query);
  const adapter = await resolveAdapter(site);
  const limit = num("limit", adapter.limit ?? 5);
  const snippetChars = num("snippet", 120);
  const ttlMs = num("cache-ttl", 300) * 1000;
  const fast = flag("fast") || !adapter.input;
  const key = cacheKey(site, query, limit);
  if (!flag("no-cache")) {
    const hit = readCache(key, ttlMs);
    if (hit) return { ...hit, cached: true };
  }

  const started = Date.now();
  const ctx = { ...base };
  const bridge = {
    evalJson: (code) => evalJson(code, ctx),
    cdp: (method, params) => cdp(method, params, ctx),
  };
  const waitMs = num("wait", adapter.wait ?? 8) * 1000;
  const marks = [];
  const mark = (name) => marks.push([name, Date.now() - started]);
  let mode = false;
  let ready = false;

  if (!fast) {
    const live = await ensureLiveTab(ctx, adapter.entry);
    mark("live-tab");
    // The tab we just opened already loaded the front door.
    if (!live.opened) await goto(adapter.entry, ctx);
    const focused = await warmFocus(bridge, adapter.input, { click: flag("click") });
    if (focused.focused) {
      mark("focused");
      await humanType(bridge.cdp, query, { log: flag("verbose") ? (m) => process.stderr.write(`${m}\n`) : undefined });
      await pressEnter(bridge.cdp);
      mark("typed");
      // Key events only reach a focused tab; a window the bridge opened earlier
      // may sit behind another one, so trust the field's value, not the call.
      if ((await fieldValue(bridge, adapter.input))?.trim() === query.trim()) {
        mode = "keys";
      } else if ((await fillByPage(bridge, adapter, query)).filled) {
        mode = "js";
      }
      if (mode) ready = !!(await waitForSelector(adapter.waitFor, { timeoutMs: waitMs }));
      mark("results-ready");
    }
  }
  if (!mode) {
    const live = await ensureLiveTab(ctx, adapter.resultsUrl(query));
    if (flag("verbose")) process.stderr.write(`live=${JSON.stringify(live)}\n`);
    if (!live.opened) await goto(adapter.resultsUrl(query), ctx);
    mark("navigated");
    ready = !!(await waitForSelector(adapter.waitFor, { timeoutMs: waitMs }));
    mode = "url";
    mark("results-ready");
  }

  await ensureCaptchaFree(site);
  await humanScroll((code) => evalJson(code, ctx));

  // Harvest only once the adapter's own "results are here" marker showed up.
  // Otherwise the generic harvester happily returns the site's sidebar or hot
  // list, which reads like an answer and is not one.
  const results = ready || flag("force")
    ? await harvest(bridge, adapter, { limit, snippetChars, budgetMs: num("harvest", 2500) })
    : [];
  mark("harvested");
  const payload = {
    site,
    query,
    typed: mode,
    tookMs: Date.now() - started,
    count: results.length,
    results,
    ...(flag("timing") ? { timing: marks } : {}),
    ...(results.length
      ? {}
      : {
          hint: ready
            ? `0 条结果（${site} · ${mode} 通道，等了 ${Math.round(waitMs / 1000)}s）：站点结构可能变了 —— webcli validate ${site} --query "测试词"`
            : `${site} 的结果区没出现（${mode} 通道，等了 ${Math.round(waitMs / 1000)}s）：多半要登录，或站点改版 —— webcli open "${adapter.resultsUrl(query)}" 看一眼`,
        }),
  };
  if (!flag("no-cache") && results.length) writeCache(key, payload);
  return payload;
}

/**
 * Read results until the list stops growing.
 *
 * Result pages stream: Bing renders three rows, then the rest. Extracting once
 * as soon as a row exists systematically loses the tail, so keep re-reading
 * until the count stops improving (or the budget runs out).
 */
async function harvest(bridge, adapter, { limit, snippetChars, budgetMs }) {
  const expression = (adapter.extract || GENERIC_RESULTS).split(LIMIT_TOKEN).join(String(limit * 2));
  const deadline = Date.now() + budgetMs;
  let best = [];
  let previous = -1;
  while (Date.now() < deadline) {
    const rows = await bridge.evalJson(expression);
    const current = normalizeResults(rows, { limit, snippetChars });
    if (current.length > best.length) best = current;
    if (best.length >= limit) break;
    if (best.length === previous) break;
    previous = best.length;
    await sleep(350);
  }
  return best;
}

/** Current value of the adapter's search box, `null` if the box is gone. */
async function fieldValue(bridge, selector) {
  return bridge.evalJson(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? String(el.value ?? "") : null; })()`);
}

/** Last resort: set the field from page JS and submit its form. */
async function fillByPage(bridge, adapter, query) {
  const code = `
(() => {
  const el = document.querySelector(${JSON.stringify(adapter.input)});
  if (!el) return { ok: false, why: "no-input" };
  const proto = Object.getPrototypeOf(el);
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, ${JSON.stringify(query)}); else el.value = ${JSON.stringify(query)};
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  const form = el.form;
  if (form?.requestSubmit) form.requestSubmit();
  else if (form) form.submit();
  else el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true }));
  return { ok: true, value: el.value };
})()`;
  const result = await bridge.evalJson(code);
  return { js: true, filled: result?.ok ?? false };
}

async function cmdRead(target) {
  const url = flag("current") ? null : target;
  if (!url && !flag("current")) throw new Error("usage: webcli read <url> | --current");
  if (url) await navigate(url, base);
  const maxChars = num("chars", 4000);
  const info = await evalJson(MAIN_TEXT, base);
  if (!info) throw new Error("page returned nothing readable");
  const text = String(info.text ?? "").slice(0, maxChars);
  return { title: info.title, url: info.url, chars: info.chars, truncated: (info.chars ?? 0) > maxChars, text };
}

async function cmdOpen(url) {
  if (!url) throw new Error("usage: webcli open <url>");
  const result = await navigate(url, base);
  return result?.data ?? result;
}

async function cmdEval(code) {
  if (!code) throw new Error('usage: webcli eval "<js>"');
  return evalJson(code, base);
}

async function cmdType(text) {
  if (!text) throw new Error('usage: webcli type "文字" --into "<selector>"');
  const bridge = {
    evalJson: (code) => evalJson(code, base),
    cdp: (method, params) => cdp(method, params, base),
  };
  if (opts.into) {
    const focused = await warmFocus(bridge, opts.into, { click: flag("click") });
    if (!focused.focused) throw new Error(`selector not found: ${opts.into}`);
  }
  await humanType(bridge.cdp, text);
  if (flag("enter")) await pressEnter(bridge.cdp);
  return { typed: [...text].length, into: opts.into ?? "focused element" };
}

async function cmdBind() {
  const result = await bind({ session: "user", surface: "browser" });
  return result?.data ?? result;
}

async function cmdSites() {
  const rows = builtinSites.map((s) => ({ site: s.site, title: s.title, verified: !!s.verified, humanTyping: !!s.input }));
  if (existsSync(paths.clis)) {
    for (const site of readdirSync(paths.clis)) {
      const dir = path.join(paths.clis, site);
      if (!statSync(dir).isDirectory()) continue;
      for (const file of readdirSync(dir)) {
        if (!file.endsWith(".mjs") && !file.endsWith(".js")) continue;
        rows.push({ site, title: `${file} (local)`, verified: false, humanTyping: false, local: path.join(dir, file) });
      }
    }
  }
  return { count: rows.length, sites: rows };
}

/** `validate` runs the adapter's own fast path so a broken selector shows up. */
async function cmdValidate(site) {
  const adapter = await resolveAdapter(site || "bing");
  const query = opts.query || "test";
  const result = await cmdSearchWith(adapter, query);
  return { site: adapter.site, query, ok: result.count > 0, count: result.count, tookMs: result.tookMs, first: result.results[0] ?? null };
}

async function cmdSearchWith(adapter, query) {
  const savedSite = opts.site;
  opts.site = adapter.site;
  try {
    const fast = opts.fast;
    opts.fast = true;
    const out = await cmdSearch(query);
    opts.fast = fast;
    return out;
  } finally {
    opts.site = savedSite;
  }
}

async function cmdInit(name) {
  if (!name || !name.includes("/")) throw new Error("usage: webcli init <site>/<command>   e.g. webcli init douyin/search");
  const [site, commandName] = name.split("/");
  const dir = path.join(paths.clis, site);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${commandName}.mjs`);
  if (existsSync(file) && !flag("force")) throw new Error(`${file} exists (use --force)`);
  const scaffold = `/**
 * ${site}/${commandName} — generated by \`webcli init\` on ${new Date().toISOString().slice(0, 10)}.
 *
 * Run it with:  webcli search "关键词" --site ${site}
 * Smoke test:   webcli validate ${site}
 *
 * Fill in the three TODO blocks by opening the site once:
 *   webcli open "<search url>" ; webcli sites ; webcli validate ${site}
 */
export default {
  site: ${JSON.stringify(site)},
  title: ${JSON.stringify(site)},
  // Where the search box lives (used for human typing); omit to go straight to resultsUrl.
  entry: "https://example.com/",
  input: "input[name=q]",
  // The URL that shows results for a query — always keep this one working.
  resultsUrl: (q) => "https://example.com/search?q=" + encodeURIComponent(q),
  // What proves results have arrived.
  waitFor: ".result",
  // Optional: page JS returning [{title, url, snippet}]. Falls back to the generic harvester.
  // extract: \`(() => [...document.querySelectorAll(".result")].map(...))()\`,
};
`;
  writeFileSync(file, scaffold);
  return { created: file, next: [`webcli search "测试词" --site ${site}`, `webcli validate ${site}`] };
}

async function cmdDoctor() {
  const port = resolvePort();
  const info = await status();
  let squat = null;
  if (!info) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(1200) });
      const body = await res.json();
      squat = body?.daemon === "webcli" ? null : body;
    } catch {
      squat = null;
    }
  }
  return {
    port,
    daemon: info ? { running: true, pid: info.pid, uptime: info.uptime } : { running: false, pidFilePid: daemonPid() },
    extensionConnected: info?.extensionConnected ?? false,
    profiles: info?.profiles ?? [],
    takenByOtherBridge: squat,
    ...(squat ? { hint: "opencli 的 daemon 占着端口；`webcli daemon takeover` 或 `opencli daemon stop` 后再试" } : {}),
    installMissing: info && !info.extensionConnected ? "扩展未连接：chrome://extensions 里启用 opencli Browser Bridge" : undefined,
    home: paths.home,
  };
}

async function cmdDaemon(sub) {
  switch (sub) {
    case "start": {
      const info = await ensureDaemon();
      return { started: true, pid: info.pid, port: info.port, extensionConnected: info.extensionConnected };
    }
    case "stop":
      return await stopDaemon();
    case "status": {
      const info = await status();
      return info ?? { running: false, pid: daemonPid(), port: resolvePort() };
    }
    case "takeover": {
      // Stops the other bridge only after it identifies itself as opencli.
      const res = await fetch(`http://127.0.0.1:${resolvePort()}/status`, { signal: AbortSignal.timeout(1500) }).catch(() => null);
      const body = res ? await res.json().catch(() => null) : null;
      if (body && body.daemon !== "webcli" && body.daemonVersion) {
        await fetch(`http://127.0.0.1:${resolvePort()}/shutdown`, { method: "POST", signal: AbortSignal.timeout(2000) }).catch(() => {});
        await sleep(1200);
      }
      const info = await ensureDaemon();
      return { tookOver: true, pid: info.pid, extensionConnected: info.extensionConnected };
    }
    default:
      return { usage: "webcli daemon start|stop|status|takeover" };
  }
}

/* ── output ─────────────────────────────────────────────────────────── */

function render(value) {
  if (flag("json")) return JSON.stringify(value, null, 2);
  if (cmd === "search" && value?.results) {
    const lines = value.results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`);
    const head = `${value.site} · ${value.count} 条 · ${value.tookMs}ms${value.cached ? " · 缓存" : ""}${value.typed ? " · 模拟输入" : ""}`;
    return [head, ...lines, ...(value.hint ? [`! ${value.hint}`] : [])].join("\n");
  }
  if (cmd === "read" && typeof value?.text === "string") {
    return `${value.title}\n${value.url}\n${value.truncated ? `(正文 ${value.chars} 字，截断到 ${value.text.length})` : ""}\n\n${value.text}`;
  }
  if (cmd === "sites" && value?.sites) {
    return value.sites.map((s) => `${s.site.padEnd(14)} ${s.verified ? "✓" : "·"} ${s.title}${s.humanTyping ? "  (可模拟输入)" : ""}${s.local ? `  ${s.local}` : ""}`).join("\n");
  }
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2);
}

async function main() {
  const query = rest.join(" ").trim();
  switch (cmd) {
    case "search":
    case "s":
      return cmdSearch(query);
    case "read":
      return cmdRead(query);
    case "open":
      return cmdOpen(query);
    case "eval":
      return cmdEval(rest.join(" "));
    case "type":
      return cmdType(query);
    case "bind":
      return cmdBind();
    case "sites":
    case "list":
      return cmdSites();
    case "init":
      return cmdInit(query);
    case "validate":
      return cmdValidate(query);
    case "doctor":
      return cmdDoctor();
    case "daemon":
      return cmdDaemon(rest[0]);
    case "help":
    case undefined:
      return HELP;
    default:
      throw new Error(`unknown command "${cmd}" — try: webcli help`);
  }
}

const HELP = `webcli — 用你已登录的浏览器搜索和读网页（零依赖）

  webcli search "关键词" [--site bing] [--limit 5] [--snippet 120] [--fast] [--human] [--bind] [--json]
  webcli read <url> | --current [--chars 4000] [--json]
  webcli open <url>
  webcli eval "<js>"
  webcli type "文字" --into "<selector>" [--enter]
  webcli bind                      把当前聚焦的标签页绑给 webcli（复用你的登录态）
  webcli sites                     内置 19 个站点 + 本地 adapter
  webcli init <site>/<command>     新建 adapter 脚手架（~/.webcli/clis）
  webcli validate <site>           冒烟测试某个站点
  webcli doctor                    桥接诊断

  --human   新开一个可见窗口、逐字输入（最像人；会抢焦点）
  --fast    直接打开结果页，不经过搜索框（最快）
  --bind    绑你当前聚焦的标签页，用你的登录态搜索
  --keep-tab  跑完保留本次开的标签页（默认关掉，免得窗口越积越多）
  webcli daemon start|stop|status|takeover`;

let exitCode = 0;
try {
  const value = await main();
  process.stdout.write(render(value) + "\n");
} catch (error) {
  const payload = { ok: false, error: error.message, ...(error.errorCode ? { errorCode: error.errorCode } : {}) };
  process.stderr.write((flag("json") ? JSON.stringify(payload, null, 2) : `webcli: ${error.message}`) + "\n");
  // Not `process.exit()` here: that would skip the cleanup below and leave the
  // tab this run opened behind.
  exitCode = error.errorCode === "captcha" ? 4 : 1;
} finally {
  // Best effort: the answer is already on stdout, so a cleanup failure must not
  // change the exit code. `--keep-tab` leaves the tab for the next run to reuse;
  // `--bind` drives the user's own tab and must never be closed.
  if (LEASE_COMMANDS.has(cmd) && !flag("keep-tab") && !flag("bind")) {
    const how = await releaseTab(base);
    if (process.env.WEBCLI_DEBUG) process.stderr.write(`cleanup: ${how}\n`);
  }
}
process.exit(exitCode);

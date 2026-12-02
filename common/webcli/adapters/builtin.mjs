/**
 * The 20 built-in sites.
 *
 * Each entry is data, not code: where the site's front door is, which selector
 * to type into, what proves the results have arrived, and — when the generic
 * harvester is not good enough — a site-specific extractor. Adding a site means
 * adding one object here (or a user adapter under ~/.webcli/clis).
 *
 * `verified: true` = exercised end-to-end from this machine against the real
 * site. Anything else is written from the site's known URL shape and still
 * needs a first live run.
 */
import { AD_FILTER_BAIDU, MODERN_RESULTS } from "../lib/extract.mjs";

const enc = encodeURIComponent;

/** Bing/Google-style result rows: a heading link plus a snippet paragraph. */
const heading = (rowSel, linkSel = "h2 a, h3 a") => `
(() => {
  const rows = [...document.querySelectorAll(${JSON.stringify(rowSel)})];
  const out = [];
  for (const row of rows) {
    let a = row.querySelector(${JSON.stringify(linkSel)});
    // Sites moved the link out of the heading (bilibili: heading is plain text,
    // the card's own anchor holds the title). Fall back to the anchor with the
    // most visible text — the owner/feedback/tracker links are all shorter.
    if (!a || !a.href || (a.innerText || "").trim().length < 2) {
      const cands = [...row.querySelectorAll("a[href]")].filter((x) => /^https?:/.test(x.href));
      cands.sort((x, y) => (y.innerText || "").trim().length - (x.innerText || "").trim().length);
      if (cands[0]) a = cands[0];
    }
    if (!a || !a.href) continue;
    // Ad rows carry tracking hosts and label themselves 广告/反馈成功; skip them.
    if (/^https?:\\/\\/(cm|ad|track|click)\./.test(a.href)) continue;
    let title = (a.innerText || a.textContent || "").trim().replace(/\\s+/g, " ");
    if (/^(广告|反馈成功|首页|登录|注册|更多)$/.test(title)) continue;
    if (title.length < 2) continue;
    const snippet = (row.innerText || row.textContent || "").replace(title, "").replace(/\\s+/g, " ").trim().slice(0, 320);
    out.push({ title, url: a.href, snippet });
    if (out.length >= __LIMIT__) break;
  }
  return out;
})()`;

export const builtinSites = [
  {
    site: "bing",
    title: "必应",
    verified: true,
    entry: "https://cn.bing.com/",
    input: "#sb_form_q",
    resultsUrl: (q) => `https://cn.bing.com/search?q=${enc(q)}`,
    waitFor: "#b_results li.b_algo",
    extract: heading("#b_results > li.b_algo", "h2 a"),
  },
  {
    site: "baidu",
    title: "百度",
    verified: true,
    entry: "https://www.baidu.com/",
    input: "#kw",
    resultsUrl: (q) => `https://www.baidu.com/s?wd=${enc(q)}`,
    waitFor: "#content_left .c-container, #content_left .result",
    // `mu` carries the real destination; the visible href is a click tracker.
    // The filter must live *inside* the IIFE: `harvest()` re-evaluates the same
    // expression in the same tab until the list stops growing, and a top-level
    // `const isAd` throws "already been declared" on the second pass.
    extract: `(() => {
${AD_FILTER_BAIDU}
  const out = [];
  for (const row of document.querySelectorAll("#content_left .result, #content_left .c-container")) {
    if (isAd(row)) continue;
    const a = row.querySelector("h3 a") || row.querySelector("a");
    if (!a) continue;
    const title = (a.innerText || a.textContent || "").trim().replace(/\\s+/g, " ");
    if (title.length < 2) continue;
    const mu = row.getAttribute("mu") || "";
    const url = /^https?:/.test(mu) ? mu : a.href;
    if (!url) continue;
    const snippet = (row.innerText || row.textContent || "").replace(title, "").replace(/\\s+/g, " ").trim().slice(0, 320);
    out.push({ title, url, snippet });
    if (out.length >= __LIMIT__) break;
  }
  return out;
})()`,
  },
  {
    site: "google",
    title: "Google",
    entry: "https://www.google.com/",
    input: "textarea[name=q], input[name=q]",
    resultsUrl: (q) => `https://www.google.com/search?q=${enc(q)}`,
    waitFor: "#search a h3, #rso a h3",
    extract: `
(() => {
  const out = [];
  for (const h of document.querySelectorAll("#rso a h3, #search a h3")) {
    const a = h.closest("a");
    if (!a || !a.href) continue;
    const title = (h.innerText || "").trim();
    const block = h.closest("div.g, div[data-hveid]") || a.parentElement;
    const snippet = (block?.innerText || "").replace(title, "").replace(/\\s+/g, " ").trim().slice(0, 320);
    out.push({ title, url: a.href, snippet });
    if (out.length >= __LIMIT__) break;
  }
  return out;
})()`,
  },
  {
    site: "duckduckgo",
    title: "DuckDuckGo",
    entry: "https://duckduckgo.com/",
    input: "#searchbox_input, input[name=q]",
    resultsUrl: (q) => `https://duckduckgo.com/?q=${enc(q)}&ia=web`,
    waitFor: "article[data-testid=result]",
    extract: heading("article[data-testid=result]", "a[data-testid=result-title-a], h2 a"),
  },
  {
    site: "sogou",
    title: "搜狗",
    entry: "https://www.sogou.com/",
    input: "#query",
    resultsUrl: (q) => `https://www.sogou.com/web?query=${enc(q)}`,
    waitFor: ".vrwrap, .rb",
    extract: heading(".vrwrap, .rb", "h3 a"),
  },
  {
    site: "weibo",
    title: "微博",
    resultsUrl: (q) => `https://s.weibo.com/weibo?q=${enc(q)}`,
    waitFor: ".card-wrap, #pl_feedlist_index",
    extract: heading(".card-wrap", ".content .info a.name, .from a"),
  },
  {
    site: "bilibili",
    title: "哔哩哔哩",
    verified: true,
    // Cards (`li.bili-video-card`) wrap the link *outside* the heading: the
    // title lives in a bare `<a href=//www.bilibili.com/video/BV…>` sibling of
    // the `<h3>`, and the row also carries an owner link and a 反馈 link.
    // `heading()` therefore falls back to the anchor with the longest text
    // (the title one) and skips ad rows on `cm.bilibili.com`.
    resultsUrl: (q) => `https://search.bilibili.com/all?keyword=${enc(q)}`,
    waitFor: ".bili-video-card, .video-list",
    extract: heading(".bili-video-card", ".bili-video-card__info--tit a, h3 a"),
  },
  {
    site: "xiaohongshu",
    title: "小红书",
    resultsUrl: (q) => `https://www.xiaohongshu.com/search_result?keyword=${enc(q)}`,
    waitFor: "section.note-item, .note-item",
    extract: heading("section.note-item, .note-item", "a.title, a[href*='/explore/']"),
  },
  {
    site: "douban",
    title: "豆瓣",
    resultsUrl: (q) => `https://www.douban.com/search?q=${enc(q)}`,
    waitFor: ".result",
    extract: heading(".result", ".title a, h3 a"),
  },
  {
    site: "toutiao",
    title: "头条",
    verified: true,
    // Organic rows share `.result-content`; each row's anchor is a tracker
    // (`search/jump?…&url=` / `article.zlink.toutiao.com/…?h5_url=`), so unwrap
    // to the destination and drop the campaign query string — otherwise one
    // result costs more tokens than the rest of the answer.
    resultsUrl: (q) => `https://so.toutiao.com/search?keyword=${enc(q)}&pd=synthesis`,
    waitFor: ".result-content",
    extract: `
(() => {
  const clean = (href, depth) => {
    try {
      const u = new URL(href, location.href);
      if ((depth || 0) < 3) {
        for (const key of ["url", "h5_url", "target"]) {
          const real = u.searchParams.get(key);
          if (real && /^https?:/.test(real)) return clean(real, (depth || 0) + 1);
        }
      }
      const m = u.pathname.match(/\\/(group|article|video)\\/(\\d{6,})/);
      if (m) return "https://www.toutiao.com/" + m[1] + "/" + m[2] + "/";
      u.search = "";
      u.hash = "";
      return u.toString();
    } catch { return href; }
  };
  const titleOf = (row) => {
    const el = row.querySelector(".l-card-title, [class*=title] h3, h3");
    const direct = (el?.innerText || "").trim().replace(/\\s+/g, " ");
    if (direct.length >= 6) return direct;
    for (const line of (row.innerText || "").split("\\n").map((s) => s.trim())) {
      if (line.length < 6) continue;
      if (/^\\d{1,2}:\\d{2}$/.test(line)) continue;
      if (/·\\s*\\d|\\d+次播放|\\d{4}年\\d{1,2}月/.test(line)) continue;
      return line;
    }
    return "";
  };
  const out = [];
  const seen = new Set();
  for (const row of document.querySelectorAll(".result-content")) {
    const title = titleOf(row);
    if (title.length < 4) continue;
    const a = row.querySelector("a[href]");
    if (!a) continue;
    const url = clean(a.href, 0);
    if (!/^https?:/.test(url) || seen.has(url)) continue;
    if (/^https:\\/\\/so\\.toutiao\\.com\\//.test(url)) continue;
    seen.add(url);
    const snippet = (row.innerText || "").replace(title, "").replace(/\\s+/g, " ").trim().slice(0, 320);
    out.push({ title: title.slice(0, 140), url, snippet });
    if (out.length >= __LIMIT__) break;
  }
  return out;
})()`,
  },
  {
    site: "douyin",
    title: "抖音",
    verified: true,
    // Douyin ships hashed class names but two stable hooks: the card wrapper
    // carries `id=waterfall_item_<awemeId>` (grid layout) and older feed cards
    // embed a `video_<id>` class; the visible anchors point at author profiles,
    // so the video URL is rebuilt from whichever id we find.
    // The result wall is client-rendered and often lands past the 8s default.
    resultsUrl: (q) => `https://www.douyin.com/search/${enc(q)}?type=general`,
    waitFor: ".search-result-card, .search-result-card-V2",
    wait: 15,
    extract: `
(() => {
  const idOf = (row) => {
    const holder = row.closest("[id^=waterfall_item_]") || row.closest("li[id],div[id]");
    const byId = (holder?.id || "").match(/(\\d{6,})/);
    if (byId) return byId[1];
    const byClass = (row.outerHTML || "").match(/video_(\\d{6,})/);
    return byClass ? byClass[1] : "";
  };
  const out = [];
  const seen = new Set();
  for (const row of document.querySelectorAll(".search-result-card, .search-result-card-V2")) {
    const vid = idOf(row);
    if (!vid || seen.has(vid)) continue;
    seen.add(vid);
    const lines = (row.innerText || "").split("\\n").map((s) => s.trim()).filter((s) => s.length > 6);
    const title = lines.find((s) => !/·\\s*\\d/.test(s) && !/^\\d{1,2}:\\d{2}/.test(s)) || lines[0] || "";
    if (title.length < 4) continue;
    const rest = lines.filter((s) => s !== title && !/^\\d{1,2}:\\d{2}(\\/\\d{1,2}:\\d{2})?$/.test(s));
    const snippet = rest.join(" ").replace(/\\s+/g, " ").trim().slice(0, 320);
    out.push({ title: title.slice(0, 140), url: "https://www.douyin.com/video/" + vid, snippet });
    if (out.length >= __LIMIT__) break;
  }
  return out;
})()`,
  },
  {
    site: "36kr",
    title: "36氪",
    resultsUrl: (q) => `https://36kr.com/search/articles/${enc(q)}`,
    waitFor: ".search-article-item, .article-item",
    extract: heading(".search-article-item, .article-item", "a"),
  },
  {
    site: "github",
    title: "GitHub",
    entry: "https://github.com/",
    input: "input[name=q], #query-builder-test",
    resultsUrl: (q) => `https://github.com/search?q=${enc(q)}&type=repositories`,
    waitFor: "[data-testid=results-list], .search-title, #search-results",
    extract: `
(() => {
  const out = [];
  for (const row of document.querySelectorAll("[data-testid=results-list] > div, .box .repo-list-item")) {
    const a = row.querySelector("a[href^='/'], a[href^='https://github.com/']");
    if (!a) continue;
    const title = (a.innerText || "").trim().split("\\n")[0];
    if (!title) continue;
    const snippet = (row.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 320);
    out.push({ title, url: a.href, snippet });
    if (out.length >= __LIMIT__) break;
  }
  return out;
})()`,
  },
  {
    site: "npm",
    title: "npm",
    entry: "https://www.npmjs.com/",
    input: "input[name=q], #search",
    resultsUrl: (q) => `https://www.npmjs.com/search?q=${enc(q)}`,
    waitFor: "section, .f47e5d04",
    extract: MODERN_RESULTS,
  },
  {
    site: "reddit",
    title: "Reddit",
    resultsUrl: (q) => `https://www.reddit.com/search/?q=${enc(q)}`,
    waitFor: "search-telemetry-tracker, shreddit-post, .search-result",
    extract: MODERN_RESULTS,
  },
  {
    site: "hackernews",
    title: "Hacker News",
    resultsUrl: (q) => `https://hn.algolia.com/?q=${enc(q)}`,
    waitFor: ".Story_title, .Story",
    extract: heading(".Story", ".Story_title a, a"),
  },
  {
    site: "youtube",
    title: "YouTube",
    entry: "https://www.youtube.com/",
    input: "input#search, input[name=search_query]",
    resultsUrl: (q) => `https://www.youtube.com/results?search_query=${enc(q)}`,
    waitFor: "ytd-video-renderer, ytd-rich-item-renderer",
    extract: heading("ytd-video-renderer", "#video-title, a#video-title-link"),
  },
  {
    site: "wikipedia",
    title: "维基百科",
    entry: "https://zh.wikipedia.org/",
    input: "input[name=search], #searchInput",
    resultsUrl: (q) => `https://zh.wikipedia.org/w/index.php?search=${enc(q)}`,
    waitFor: ".mw-search-results, #mw-content-text",
    extract: `
(() => {
  const out = [];
  for (const row of document.querySelectorAll(".mw-search-result-heading a, .mw-search-results li")) {
    const a = row.matches("a") ? row : row.querySelector("a");
    if (!a || !a.href) continue;
    const block = row.closest("li") || row;
    const snippet = (block.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 320);
    out.push({ title: (a.innerText || "").trim(), url: a.href, snippet });
    if (out.length >= __LIMIT__) break;
  }
  if (!out.length) {
    const h1 = document.querySelector("#firstHeading");
    if (h1) out.push({ title: h1.innerText.trim(), url: location.href, snippet: (document.querySelector("#mw-content-text")?.innerText || "").replace(/\\s+/g, " ").slice(0, 320) });
  }
  return out;
})()`,
  },
  {
    site: "x",
    title: "X（推特）",
    // Needs two things a plain tab does not guarantee: network access to x.com
    // (blocked from mainland China — the browser must already be proxied) and a
    // logged-in session (x.com/search shows a login wall otherwise).
    resultsUrl: (q) => `https://x.com/search?q=${enc(q)}&f=live`,
    waitFor: "article[data-testid=tweet]",
    extract: `
(() => {
  const out = [];
  const seen = new Set();
  for (const row of document.querySelectorAll("article[data-testid=tweet]")) {
    const text = (row.querySelector("[data-testid=tweetText]")?.innerText || "").replace(/\\s+/g, " ").trim();
    const link = row.querySelector("a[href*='/status/']");
    if (!link || !text) continue;
    const url = link.href.split("?")[0];
    if (seen.has(url)) continue;
    seen.add(url);
    const user = (row.querySelector("[data-testid=User-Name]")?.innerText || "").split("\\n")[0].trim();
    const title = (user ? user + ": " : "") + text.slice(0, 100);
    out.push({ title: title.slice(0, 140), url, snippet: text.slice(0, 320) });
    if (out.length >= __LIMIT__) break;
  }
  return out;
})()`,
  },
  {
    site: "stackoverflow",
    title: "Stack Overflow",
    entry: "https://stackoverflow.com/",
    input: "input[name=q], .s-input",
    resultsUrl: (q) => `https://stackoverflow.com/search?q=${enc(q)}`,
    waitFor: ".s-post-summary, .question-summary",
    extract: heading(".s-post-summary, .question-summary", ".s-link, h3 a"),
  },
];

export const builtinByName = new Map(builtinSites.map((s) => [s.site, s]));

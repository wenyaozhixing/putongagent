/**
 * Page-side extractors shipped as JS source strings (they run inside the tab,
 * through the extension's `exec` action, so they never touch Node).
 */

/** Token replaced by the caller's limit before evaluation. */
export const LIMIT_TOKEN = "__LIMIT__";

/**
 * Generic harvester: no site selectors, just "links that look like results".
 * Used by sites whose DOM is either unknown or rebuilt weekly.
 */
export const GENERIC_RESULTS = `
(() => {
  const skip = /^(首页|登录|注册|更多|下一页|上一页|设置|帮助|反馈|关于我们|隐私|广告|English)$/;
  const container = document.querySelector("#content_left, #b_results, main, [role=main], #content, .content, .results") || document.body;
  const out = [];
  const seen = new Set();
  const base = location.hostname.replace(/^www\\./, "");
  for (const a of container.querySelectorAll("a[href]")) {
    const href = a.href || "";
    if (!/^https?:/.test(href)) continue;
    if (seen.has(href)) continue;
    const title = (a.innerText || a.textContent || "").trim().replace(/\\s+/g, " ");
    if (title.length < 6 || title.length > 140) continue;
    if (skip.test(title)) continue;
    const row = a.closest("li, article, section, div[class*=item], div[class*=result], div[class*=card]") || a.parentElement;
    const snippet = (row?.innerText || "").replace(title, "").replace(/\\s+/g, " ").trim().slice(0, 320);
    seen.add(href);
    out.push({ title, url: href, snippet });
    if (out.length >= __LIMIT__) break;
  }
  return out;
})()`;

/** Same idea, but tolerates modern shadow-DOM/custom-element wrappers. */
export const MODERN_RESULTS = `
(() => {
  const out = [];
  const seen = new Set();
  const roots = [document];
  for (const el of document.querySelectorAll("*")) {
    if (el.shadowRoot) roots.push(el.shadowRoot);
    if (roots.length > 40) break;
  }
  for (const root of roots) {
    for (const a of root.querySelectorAll("a[href]")) {
      const href = a.href || "";
      if (!/^https?:/.test(href) || seen.has(href)) continue;
      const title = (a.innerText || a.textContent || "").trim().replace(/\\s+/g, " ");
      if (title.length < 6 || title.length > 140) continue;
      const row = a.closest("li, article, section, div[class*=item], div[class*=result], div[class*=card]") || a.parentElement;
      const snippet = (row?.innerText || "").replace(title, "").replace(/\\s+/g, " ").trim().slice(0, 320);
      seen.add(href);
      out.push({ title, url: href, snippet });
      if (out.length >= __LIMIT__) break;
    }
  }
  return out;
})()`;

/**
 * Unlike the other snippets this one is a *declaration*, not an expression: wrap
 * it inside the caller's IIFE, never paste it at the top level of a page-side
 * script that may be evaluated twice (see `builtin.mjs` baidu adapter).
 *
 * Baidu mixes paid units into the result stream under four different markers,
 * none of which appears on every ad: a `data-tuiguang` attribute (sometimes on
 * a descendant, not the row), an `ec-`/`ec_` class or tpl prefix, a trailing
 * 广告/推广 label, or a `baidu.php` click tracker. Any one of them means skip.
 */
export const AD_FILTER_BAIDU = `
const isAd = (row) => {
  if (row.hasAttribute("data-tuiguang") || row.querySelector("[data-tuiguang]")) return true;
  const marks = [row.getAttribute("tpl") || "", row.className || ""].join(" ") + " " +
    [...row.querySelectorAll("[tpl]")].map((e) => e.getAttribute("tpl")).join(" ");
  if (/note_lead|fw_|recommend_list|brand_|ad_|ec[-_]/.test(marks)) return true;
  const tail = (row.innerText || row.textContent || "").replace(/\\s+/g, " ").trim().slice(-24);
  if (/(广告|推广)$/.test(tail)) return true;
  return false;
};`;

/** Readable main text of the current page — used by `webcli read`. */
export const MAIN_TEXT = `
(() => {
  const pick = document.querySelector("article, main, [role=main], #mw-content-text, .article-content, #content, .post, .entry-content");
  const node = pick || document.body;
  const clone = node.cloneNode(true);
  for (const el of clone.querySelectorAll("script,style,noscript,nav,header,footer,aside,form,iframe,svg,button")) el.remove();
  const text = (clone.innerText || clone.textContent || "")
    .replace(/[ \\t\\u00a0]+/g, " ")
    .replace(/\\n{3,}/g, "\\n\\n")
    .trim();
  const links = [...node.querySelectorAll("a[href]")].length;
  return {
    title: document.title,
    url: location.href,
    text,
    chars: text.length,
    links,
  };
})()`;

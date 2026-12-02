/**
 * Bing web search via browser DOM extraction.
 *
 * Strategy: PUBLIC_API-free page fetch is not reliable (Bing serves obfuscated
 * JS shells to plain fetch), so we drive the real SERP and read stable
 * `#b_results > li.b_algo` blocks (semantic anchors: h2 > a, .b_caption p).
 *
 * Pagination: `&first=1`, `&first=11`, ... (10 per page).
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, EmptyResultError } from '@jackwener/opencli/errors';

// Bing serves a fixed 10 results per page to anonymous sessions and ignores
// both `count=` and `first=` (it silently redirects back to page 1), so the
// honest ceiling is one page. Verified 2026-11-06.
const MAX_LIMIT = 10;

function boundedLimit(value) {
    const raw = value ?? 10;
    const parsed = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
        throw new ArgumentError(`--limit must be an integer between 1 and ${MAX_LIMIT} (Bing serves 10 results per page to anonymous sessions), got ${JSON.stringify(value)}`);
    }
    return parsed;
}

const EXTRACT_JS = `
(function() {
  var out = [];
  var seen = {};
  var items = document.querySelectorAll('#b_results > li.b_algo');
  for (var i = 0; i < items.length; i++) {
    var el = items[i];
    var a = el.querySelector('h2 a[href]');
    if (!a) continue;
    var href = a.href || '';
    if (!/^https?:/i.test(href)) continue;
    if (href.indexOf('bing.com/aclick') !== -1) continue;
    if (seen[href]) continue;
    seen[href] = 1;
    var h2 = el.querySelector('h2');
    var title = (h2 ? h2.textContent : a.textContent || '').trim().replace(/\\s+/g, ' ');
    if (!title) continue;
    var snipEl = el.querySelector('.b_caption p')
      || el.querySelector('.b_algoSlug')
      || el.querySelector('.b_lineclamp2, .b_lineclamp3, .b_lineclamp4');
    var snip = snipEl ? snipEl.textContent.trim() : '';
    if (!snip) {
      var ps = el.querySelectorAll('p');
      for (var k = 0; k < ps.length; k++) {
        var t = ps[k].textContent.trim();
        if (t.length >= 30) { snip = t; break; }
      }
    }
    var citeEl = el.querySelector('cite') || el.querySelector('.tptt');
    out.push([title, href, snip.slice(0, 300).replace(/\\s+/g, ' '), citeEl ? citeEl.textContent.trim() : '']);
  }
  return out;
})()
`;

cli({
    site: 'bing',
    name: 'search',
    access: 'read',
    description: 'Search Bing',
    domain: 'bing.com',
    strategy: Strategy.PUBLIC,
    browser: true,
    args: [
        { name: 'keyword', positional: true, required: true, help: 'Search query' },
        { name: 'limit', type: 'int', default: 10, help: 'Number of results (1-10; Bing serves one page of 10)' },
        { name: 'lang', default: 'zh-CN', help: 'UI language, e.g. zh-CN / en-US' },
        { name: 'region', help: 'Market code, e.g. zh-CN / en-US (maps to --cc)' },
    ],
    columns: ['rank', 'title', 'url', 'snippet', 'displayUrl'],
    func: async (page, args) => {
        const limit = boundedLimit(args.limit);
        const keyword = String(args.keyword ?? '').trim();
        if (!keyword) throw new ArgumentError('keyword cannot be empty');
        const extra = new URLSearchParams({ setlang: String(args.lang || 'zh-CN') });
        if (args.region) extra.set('cc', String(args.region));

        const url = `https://www.bing.com/search?q=${encodeURIComponent(keyword)}&${extra.toString()}`;
        await page.goto(url);
        try {
            await page.wait({ selector: '#b_results li.b_algo h2', timeout: 8 });
        }
        catch {
            await page.wait(2).catch(() => {});
        }
        const raw = await page.evaluate(EXTRACT_JS);
        const items = Array.isArray(raw) ? raw : [];
        if (items.length === 0) {
            throw new EmptyResultError(`Bing returned no results for "${keyword}" (possible consent wall or captcha)`);
        }
        const rows = [];
        const seen = new Set();
        for (const [title, href, snippet, displayUrl] of items) {
            if (rows.length >= limit) break;
            if (seen.has(href)) continue;
            seen.add(href);
            rows.push({ rank: rows.length + 1, title, url: href, snippet, displayUrl });
        }
        return rows;
    },
});


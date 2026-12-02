/**
 * Baidu web search via browser DOM extraction.
 *
 * Baidu's SERP is SSR HTML, but plain Node fetch gets a JS shell / risk page,
 * so we drive the real page (keeps cookies + BAIDUID) and read
 * `#content_left > div.result` blocks. Result titles link through
 * `www.baidu.com/link?url=...`; real destinations are optional-resolved with an
 * in-page fetch (response.url after redirect), off by default to stay gentle.
 *
 * Ads: Baidu mixes three kinds of paid units into the same `#content_left`
 * stream, and only some carry `data-tuiguang`:
 *   1. classic 推广 blocks  -> `[data-tuiguang]` / `[class*=tuiguang]` / a "广告" label
 *   2. self-product cards   -> distinctive `tpl` (note_lead 精选笔记, fw_* 精选服务/惠生活, recommend_list, brand_*)
 *   3. paid landing pages   -> real target on localsite.baidu.com / mbd .../dtlanding* (知了爱学, 信息流落地页)
 * All three are dropped by default; `--include-ads` keeps them.
 *
 * Pagination: `&pn=10`, `&pn=20`, ... (10 per page).
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, EmptyResultError } from '@jackwener/opencli/errors';

const PAGE_SIZE = 10;
const MAX_LIMIT = 30;

function boundedLimit(value) {
    const raw = value ?? 10;
    const parsed = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
        throw new ArgumentError(`--limit must be an integer between 1 and ${MAX_LIMIT}, got ${JSON.stringify(value)}`);
    }
    return parsed;
}

const extractJs = (keepAds) => `
(function() {
  var KEEP_ADS = ${keepAds ? 'true' : 'false'};
  var AD_TPL = /^(fw_|note_|brand_|ad_|ec_|san_ad)|^recommend_list$|tuiguang/i;
  var AD_LABEL = /^(广告|推广|品牌广告|商家推广|赞助)$/;
  var AD_TARGET = /^(https?:\\/\\/)?([a-z0-9-]+\\.)*localsite\\.baidu\\.com|([a-z0-9-]+\\.)*recommend_list\\.baidu\\.com|([a-z0-9-]+\\.)*mbd\\.baidu\\.com\\/newspage\\/data\\/dtlanding/i;
  var out = [];
  var seen = {};
  var nodes = document.querySelectorAll('#content_left > div[class*="result"]');
  for (var i = 0; i < nodes.length; i++) {
    var el = nodes[i];
    if (!KEEP_ADS) {
    // 1) classic 推广 units
    if (el.getAttribute('data-tuiguang') !== null) continue;
    if (el.querySelector('[data-tuiguang]')) continue;
    var adNode = el.querySelector('[class*="tuiguang"], [class*="ec_ad"], [class*="ec-ad"], .ec_adv');
    if (adNode) continue;
    // 2) self-product / paid cards by tpl marker
    if (AD_TPL.test(el.getAttribute('tpl') || '')) continue;
    // 3) explicit 广告 label (small text node)
    var labelled = false;
    var marks = el.querySelectorAll('span, em, i, a');
    for (var m = 0; m < marks.length; m++) {
      if (AD_LABEL.test((marks[m].textContent || '').trim())) { labelled = true; break; }
    }
    if (labelled) continue;
    }
    var h3 = el.querySelector('h3');
    if (!h3) continue;
    var a = h3.querySelector('a[href]') || el.querySelector('a[href]');
    if (!a) continue;
    var href = a.href || '';
    if (!/^https?:/i.test(href)) continue;
    var title = (h3.textContent || '').trim().replace(/\\s+/g, ' ');
    if (!title) continue;
    var key = title + '|' + href;
    if (seen[key]) continue;
    seen[key] = 1;
    var real = h3.getAttribute('mu') || el.getAttribute('mu') || a.getAttribute('data-landurl') || '';
    if (/^(null|undefined|#|javascript:.*)$/i.test(real)) real = '';
    // 3) paid landing hosts (checked on the declared target too)
    if (!KEEP_ADS && real && AD_TARGET.test(real)) continue;
    var snipEl = el.querySelector('.c-abstract')
      || el.querySelector('[class*="content-right"]')
      || el.querySelector('.c-span-last');
    var snip = snipEl ? snipEl.textContent.trim() : '';
    if (!snip) {
      var full = (el.innerText || '').replace(/\\s+/g, ' ').trim();
      snip = full.indexOf(title) === 0 ? full.slice(title.length).trim() : full;
    }
    var srcEl = el.querySelector('.c-showurl') || el.querySelector('[class*="source-text"]') || el.querySelector('.c-color-gray');
    var displayUrl = srcEl ? srcEl.textContent.trim().replace(/\\s+/g, ' ') : '';
    out.push([title, href, real, snip.slice(0, 300), displayUrl]);
  }
  return out;
})()
`;

async function resolveRedirects(page, urls) {
    if (urls.length === 0) return [];
    const js = `(function(list){ return Promise.all(list.map(function(u){
      return fetch(u, { redirect: 'follow', credentials: 'include' })
        .then(function(r){ return r && r.url ? r.url : u; })
        .catch(function(){ return u; });
    })); })(${JSON.stringify(urls)})`;
    try {
        const out = await page.evaluate(js);
        return Array.isArray(out) ? out : [];
    }
    catch {
        return [];
    }
}

cli({
    site: 'baidu',
    name: 'search',
    access: 'read',
    description: 'Search Baidu',
    domain: 'baidu.com',
    strategy: Strategy.PUBLIC,
    browser: true,
    args: [
        { name: 'keyword', positional: true, required: true, help: 'Search query' },
        { name: 'limit', type: 'int', default: 10, help: 'Number of results (1-30)' },
        { name: 'resolve-url', type: 'boolean', default: false, help: 'Resolve www.baidu.com/link redirects to real URLs (slower)' },
        { name: 'time', help: 'Time range: d (day), w (week), m (month), y (year)' },
        { name: 'include-ads', type: 'boolean', default: false, help: 'Keep paid 推广 / self-product ad cards (filtered out by default)' },
    ],
    columns: ['rank', 'title', 'url', 'snippet', 'displayUrl'],
    func: async (page, args) => {
        const limit = boundedLimit(args.limit);
        const keyword = String(args.keyword ?? '').trim();
        if (!keyword) throw new ArgumentError('keyword cannot be empty');
        if (args.time && !/^(d|w|m|y)$/.test(String(args.time))) {
            throw new ArgumentError('--time must be one of d, w, m, or y');
        }

        const rows = [];
        const seen = new Set();
        for (let pn = 0; rows.length < limit && pn < MAX_LIMIT; pn += PAGE_SIZE) {
            let url = `https://www.baidu.com/s?wd=${encodeURIComponent(keyword)}&rn=${PAGE_SIZE}&pn=${pn}`;
            if (args.time) {
                const span = { d: 86400e3, w: 7 * 86400e3, m: 30 * 86400e3, y: 365 * 86400e3 }[String(args.time)];
                // Baidu gpc uses SECOND-level epoch millis/1000 (ms values silently filter everything out).
                const now = Math.floor(Date.now() / 1000);
                url += `&gpc=${encodeURIComponent(`stf=${now - Math.floor(span / 1000)},${now}|stftype=1`)}`;
            }
            await page.goto(url);
            try {
                await page.wait({ selector: '#content_left h3', timeout: 8 });
            }
            catch {
                await page.wait(2).catch(() => {});
            }
            const raw = await page.evaluate(extractJs(args['include-ads']));
            const items = Array.isArray(raw) ? raw : [];
            if (items.length === 0) {
                if (rows.length === 0) {
                    const diag = await page.evaluate(`(function(){
                        var href = (location.href || '');
                        var body = document.body ? (document.body.innerText || '').slice(0, 400) : '';
                        return { href: href, risk: /wappass\.baidu\.com|安全验证|请输入验证码|captcha/i.test(href + ' ' + body) };
                    })()`);
                    if (diag && diag.risk) {
                        throw new EmptyResultError(
                            `Baidu served its 安全验证 page (wappass) for "${keyword}" — one-time manual unlock needed: open a browser tab on baidu.com, finish the slider, then retry`,
                        );
                    }
                    throw new EmptyResultError(`Baidu returned no results for "${keyword}"`);
                }
                break;
            }
            let added = 0;
            for (const [title, href, real, snippet, displayUrl] of items) {
                if (rows.length >= limit) break;
                if (seen.has(href)) continue;
                seen.add(href);
                rows.push({ rank: rows.length + 1, title, url: real || href, snippet, displayUrl });
                added++;
            }
            if (added === 0) break;
        }

        if (args['resolve-url']) {
            const targets = rows.filter((r) => /baidu\.com\/link\?/.test(r.url));
            const resolved = await resolveRedirects(page, targets.map((r) => r.url));
            targets.forEach((row, i) => {
                const real = resolved[i];
                if (real && !/baidu\.com\/link\?/.test(real)) row.url = real;
            });
        }

        return rows;
    },
});

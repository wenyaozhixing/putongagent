# webcli — 用已登录的浏览器搜索和读网页

平台内置的浏览器工具。零依赖（只用 Node 内置模块），约 108KB，1800 行。
给 Agent 一个 `web_search`：打开用户自己的 Chrome、逐字输入、拿回几条结果，
而不是让模型下载一整页 HTML 去啃。

```
node common/webcli/cli.mjs search "proto agent 平台"      # bing，默认 5 条
node common/webcli/cli.mjs search "rust 异步" --site baidu --limit 3
node common/webcli/cli.mjs read https://example.com/article --chars 2000
node common/webcli/cli.mjs sites                          # 20 个站点 + 本地 adapter
```

## 它是怎么做到的

```
cli.mjs ──HTTP──> daemon.mjs (:19825) ──WS──> Chrome 扩展 ──chrome.debugger──> 标签页
```

- **扩展桥**：复用 opencli 装的浏览器扩展（`chrome.debugger`），这是唯一能贴住
  “用户已登录的那个 Chrome” 的合法通道。不用 headless、不用另起 profile，
  登录态 / cookie / 插件全在。`webcli bind` 直接把用户当前这个标签页借过来。
- **daemon 常驻**：桥只有一条 WS 连接，每次搜索重新握手太慢，所以 daemon 常驻
  （`~/.webcli/` 里放 pid / log / cache）。`webcli daemon status|stop|takeover`。
  端口被 opencli 占着时，`daemon takeover` 会请它让位。
  **注意**：opencli 的 daemon 与 webcli 抢同一个 `:19825`（端口是编进扩展里的，改不了）。
  两边都会“谁用谁起”，所以装了两者的机器上是轮流在位：opencli 那条命令跑完会把端口抢回去，
  webcli 侧此时报 `extension_disconnected` / `opencli 的 daemon 占着端口`——
  要长期把端口交给 webcli 就 `opencli daemon stop`，反之 `webcli daemon stop`。
- **重启的那一秒不算失败**：daemon 刚起来、扩展还在重连时来的命令，以前会被立刻拒成
  `extension_disconnected`；现在 daemon 会在这条错误上等扩展（最多 `WEBCLI_EXT_WAIT_MS`，默认 5s），
  命令还没派出去所以重试不会重复执行；等满了才报错。扩展真的没开时仍然 5s 后失败，不会无限等。
- **像人一样输入**：`warmFocus`（scrollIntoView + focus）→ 鼠标先移到输入框 →
  逐字符 `Input.insertText`（18–55ms 抖动）→ `pressEnter`。输入框值校验不过就退回
  页面内原生 setter + `form.requestSubmit()`，再不行直接走结果 URL ——
  三条路都失败才算失败。
- **省 token**：只回 `{title, url, snippet≤120}`，硬顶 10 条，5 分钟缓存。

## 站点（20 个，`adapters/builtin.mjs`）

| 国内 | 国外 |
|---|---|
| baidu ✓ · sogou · weibo · bilibili ✓ · xiaohongshu · douban · toutiao ✓ · douyin ✓ · 36kr | bing ✓ · google · duckduckgo · github · npm · reddit · hackernews · youtube · wikipedia · x · stackoverflow |

✓ = 已实测通过。其余按页面结构写好、首跑才算数（`webcli validate <site>` 一条命令验）。

`x` 额外需要两件事：浏览器本身能访问 x.com（国内要代理），且已登录（未登录会被引到登录墙）。
每个站点就是一个 `{ entry, results, row, link }` 或一个抽取函数，改一行就能修。

## 加一个新站点 / 新取数口

```bash
node cli.mjs init mysite/search      # 生成 ~/.webcli/clis/mysite/search.mjs（带 TODO）
$EDITOR ~/.webcli/clis/mysite/search.mjs
node cli.mjs validate mysite --query "试一下"
```

`~/.webcli/clis/<site>/<command>.mjs` 里的 adapter 永远优先于内置，所以自己的改动
不会被平台升级覆盖。

## 接成 Agent 的工具（已接好）

`common/engine/runtime/pi-mcp-config.ts` 把 `mcp.mjs` 作为内置 MCP server `webcli`
注入每个 Agent：`web_search` 直接可用，`web_read` / `web_sites` 走 `tool_search`
（省 tool 列表的 token）。单个 Agent 想关掉：

```json
{ "mcpServers": { "webcli": { "enabled": false } } }
```

在 `.agent/pi/mcp.json` 或 `.pi/mcp.json` 里写都行。

## 前提

用户 Chrome 里装了扩展（`ildkmabpimmkaediidaifkhjpohdnifk`，opencli 的 Browser Bridge）。
换机要人工从 Web Store 装一次 —— Chrome 已封掉 `--load-extension` 旁路，这条绕不过去。
没装扩展时 `webcli doctor` 会说清楚，其余功能正常退化为"不可用"。

## 实测

2026-11-08，同一台机器、同一扩展（v1.0.26）、`--no-cache`、`--limit 5`：

| 站点 | 耗时 | 条数 | 输出 | 备注 |
|---|---|---|---|---|
| bing | 2.3s | 5 / 10 | 1.0KB / 2.7KB | 逐字输入（`typed: keys`） |
| baidu | 2.7–3.3s | 5–8 | 2.3KB | 推广已过滤，一页 6~10 条 |
| toutiao | 2.5s | 5 | 2.4KB | 跳转链已剥成 `toutiao.com/group/<id>` |
| douyin | 3.7–19s | 0–5 | 1.9KB | 客户端渲染，首次/冷缓存会慢 |
| bilibili | 2.2s | 5 | 1.4KB | 广告行（`cm.bilibili.com`）已剔除 |
| douban / xiaohongshu | — | 0 | — | 页面直接是登录墙（`body` < 1KB），不是适配器问题 |
| sogou | — | 0 | — | 跳 `antispider` 反爬页 |
| weibo | 3–9s | 0 | — | 未登录，站内搜索不给结果 |

单次回复 ~200 token（3 条）；结果跨 5 分钟缓存。

登录复用：桥内标签页能读到 `ylbazgbz`（用户自己的 GitHub 会话），`webcli bind` 可直接借当前聚焦的标签页。

---
name: search
version: 2.5.2
category: capability
description: 搜索外部资料或已有知识，为当前 Goal / Plan 补充必要信息，并验证来源。
---

# Search

用于当前任务确实需要外部信息或本地知识不足时的搜索。

## 流程

1. 先检查 Meta-Agent `memory/` 与 `knowledge/wiki/`。
2. 本地不足、过期或冲突时再联网搜索。
3. 关键结论优先使用官方/一手来源，并进行交叉验证。
4. 记录来源、时间和置信度。
5. 有价值的知识进入 `knowledge/raw/` → `knowledge/wiki/`。

## 执行器：`webcli`（平台内置，先自检在位）

搜索不再是 opencli 那种外部全局 CLI 的事，平台自带 `common/webcli/`（零依赖、随包走）。
**先确认它在位**，再谈调用：

```bash
# 平台根 = 含 common/webcli/ 的那一层（源码树或安装目录）
cd /home/ylb/projects/self-improve-agents && node common/webcli/cli.mjs doctor
cd /home/ylb/projects/self-improve-agents && node common/webcli/cli.mjs sites    # 1 秒内退出 = 可用
```

两条等价入口：

- **MCP 工具 `web_search`**（`query` / `site` / `limit` / `human`）：平台 `0.1.121` 起由 `common/engine/runtime/pi-mcp-config.ts` 注入每个 Agent，`web_read`、`web_sites` 需先 `tool_search` 加载。
- **命令行**：`node common/webcli/cli.mjs search "词" --site bing --limit 5`；另有 `read <url> --chars 4000`、`read --current`（读当前标签页）、`sites`、`validate <site>`、`doctor`、`bind`。

**工具列表里没有 `web_search`**（旧运行态没装这版平台，或没重启）就走命令行，别猜"工具应该存在"；
`common/webcli/cli.mjs` 也找不到 = 这台机器的平台版本还不带它，退回 `curl`/已装的 opencli 并把缺口记下来。

纪律（实测得来，违反只会更慢）：

1. **默认 bing**。百度匿名易被拉去 `wappass.baidu.com` 安全验证；命中（退出码 4）立即停手，交人工过一次滑块，不连试、不重试。同话题商业词之间留 ≥30~60s 冷却，不并行发多站点多查询。
2. **缓存 5 分钟**：`~/.webcli/cache`，key 含 `site + limit + query`（换了 `--limit` 就是另一条），TTL 默认 300s，`--no-cache` 绕过。别为"确保最新"反复刷。
3. **`limit`**：MCP 工具硬顶 10；命令行 `--limit` 不夹，但 bing 匿名一页只给 10 条。baidu 过滤掉推广后一页约 6~10 条（实测 `--limit 10` 拿到 7 条），写更大等于白等——要更多就换查询词，别加 limit。
4. **要登录态就靠用户自己的浏览器**：桥接的是用户已登录的 Chrome（同一份 cookie），不是新 profile。`--bind` 借用户当前聚焦的标签页；`--human` 新开**可见窗口并抢焦点**（更慢、会打断用户；是否更少触发风控未实测）。别自己起 headless——百度必跳滑块。
5. **覆盖 20 站**：bing/baidu/google/duckduckgo/sogou/weibo/bilibili/xiaohongshu/douban/toutiao/douyin/36kr/github/npm/reddit/hackernews/youtube/wikipedia/x/stackoverflow。**实测通过只有 bing、baidu、toutiao（头条搜索）、douyin（抖音，客户端渲染，等 15s）**，其余 16 个是"按页面结构写好、首跑才算数"——用之前先 `validate <site>`，别当已知可用。
   `x` 例外：除站点结构外还要浏览器能访问 x.com（国内必须走代理）且已登录，缺一样就是 0 条，别当 adapter 坏了。头条/抖音返回的是跳转链，adapter 已解成 `toutiao.com/group/<id>`、`douyin.com/video/<id>` 这类干净地址。
6. **取数失败先看提示**：0 条时 `webcli` 会给 hint（要登录 / 页面改版 / 等了多久）。先 `read` 一次那个页面确认结构，再改 adapter，不要盲试选择器。
   走 MCP `web_search` 时，**`isError: true` 或返回体里出现 `"ok": false` 都算失败**，把 `error` 原文记进缺口，不要当成"0 条结果"。
   `read` 返回的 `url` 是 `chrome-error://chromewebdata/`、或正文以「无法访问此网站」开头 = 抓取失败（站点不通），别当正文引用。

## 自建 adapter（站点没覆盖 / 改版了）

```bash
cd <平台根> && node common/webcli/cli.mjs init mysite/search   # 生成 ~/.webcli/clis/mysite/search.mjs
# 改这五个字段：entry（首页）、input（搜索框）、resultsUrl（结果页）、waitFor（结果区标记）、extract（可选，抽取表达式）
node common/webcli/cli.mjs validate mysite --query "试一下"
```

`~/.webcli/clis/<site>/<command>.mjs` 优先于内置，平台升级不覆盖。

**可移植副本**：共享池 `scripts/opencli/{bing,baidu}-search.js` 是 **opencli 格式**（`import … from '@jackwener/opencli/registry'`），webcli 加载不了——复制进 `~/.webcli/clis/` 只会报 `Cannot find package '@jackwener/opencli'`。要复用就按 `init` 脚手架重写成 `.mjs`，放共享池 `scripts/webcli/<site>/search.mjs`（该目录尚未建立，第一次需要时自己建）。

## 电商/硬反爬（淘宝 / 天猫 / 1688 / 京东）

这些站点不在 `webcli` 内置清单里，且阿里系会主动拦截自动化：

| 目标 | 路线 |
|---|---|
| 淘宝 / 天猫 / 1688 / 阿里系 | 有 opencli 时走 `opencli-humanize` 的 `humanize search`；没有则 `webcli open <url>` + `read`/`eval` 手工取，且**必须先人工登录**。禁止裸打搜索接口。 |
| 京东 / google / bing 等确定性站点 | `webcli search --site <站点>`，或 `read <url>` |

三条纪律（不因换执行器而变）：

1. **串行 + 冷却**：同一 Chrome 内两次电商查询间隔 ≥30~60s；禁止多站点、多查询并行发出。
2. **命中拦截立即停手**：URL 出现 `_____tmd_____/punish` 或 `x5sec`，或 webcli 报 `captcha`（退出码 4）时，交人工过验证，不连试、不重试。webcli 没有"登录"专用错误码——登录态问题表现为 **0 条 + hint**，别把 0 条当"没登录"上报，先 `read` 看一眼页面再说（`AUTH_REQUIRED`/`EMPTY_RESULT` 是 opencli 那一代的码，webcli 不会返回）。
3. **查不到就记缺口**：不换站点硬打同一信息，不编造价格或供给。

## 失败与前提

- **前提是那个 Chrome 装了扩展**（`ildkmabpimmkaediidaifkhjpohdnifk`，opencli 的 Browser Bridge）。Chrome 已封 `--load-extension` 旁路，换机必须人工从 Web Store 装一次；没装时 `doctor` 只说"扩展未连接"，搜索全部不可用。
- `doctor` 的三个结论：daemon 没起（`daemon start`）；扩展没连上（去 Chrome 看扩展是否启用）；端口被占且探活返回 `Forbidden: missing X-OpenCLI header` = 那是 opencli 的 daemon，`webcli daemon takeover` 让它让位。
- **别改 `WEBCLI_PORT`**：扩展里把 daemon 地址编译死了，改端口就是断桥。
- **webcli 的真实错误（按码处理，别猜）**：`captcha`（退出码 4，停手交人工）· `extension_disconnected` / `daemon did not start`（先 `daemon status` + `doctor` 看 `extensionConnected`，再试**一次**）· `command_timeout` / `dispatch_failed`（别连发，缩 limit 重来）· `daemon_shutdown`（`daemon start`）。
- 搜索不到、来源冲突或工具不可用时，明确记录缺口，不编造结果。
- `knowledge/wiki/topics/opencli-search-adapters.md` 是 **opencli 时代**的资料（`~/.opencli/clis/`、176 站、`--resolve-url`），只对 opencli 有效，别拿来指导 webcli。

## 变更记录

- 2.5.1 — 去掉内置 `zhihu`（站点给空白页，实测 0 条，留着只会误导）：19 站，其余未实测站点 17 个；站点清单与 webcli `builtin.mjs` / `README` / MCP 工具描述同步。
- 2.5.0 — 按评审实测再修：`baidu` 的 limit 说法改为"过滤后一页 6~10 条"（webcli 的 `const isAd` 重复声明缺陷已修，`--limit 10` 实测 7 条）；`AUTH_REQUIRED`/`EMPTY_RESULT` 标注为 opencli 遗留码、换成 webcli 真实错误码表；补 MCP `ok:false`/`isError` 判定与 `read` 的 `chrome-error://` 失败判定；`--human` 去掉"更不容易被拦"这一未实测说法。
- 2.4.0 — 按三家评审修正：加"执行器在位自检"（MCP 工具只存在于 0.1.121+ 运行态，缺了走 CLI）、`<repo>` 改成可照抄的"平台根"取法、adapter 字段名改对（`entry/input/resultsUrl/waitFor/extract`）、共享池 `scripts/opencli/*` 明确为 opencli 格式不可直接复用、`limit` 数字拆清（MCP 硬顶 10 / CLI 不夹 / 删掉 baidu 30）、20 站标注"实测仅 bing+baidu"、缓存 key 含 limit、补扩展前提与 `WEBCLI_PORT` 禁改。
- 2.3.0 — 执行器从 opencli 换成平台内置 `webcli`（MCP 工具 `web_search` + `cli.mjs`）：20 站清单、缓存 5 分钟、limit≤10、adapter 落点改为 `~/.webcli/clis/` 与 `init`/`validate`；明确淘宝/1688/京东不在内置、仍需人工登录与串行冷却。
- 2.2.0 — 新增「私有搜索 adapter（bing/baidu）」：可移植副本存放位置、bing 每页 10 条上限、baidu 三类广告过滤与 `wappass` 风控识别。
- 2.1.0 — 新增「电商/浏览器抓取路线」：硬目标强制走 `humanize`、串行冷却、反爬命中分诊（`AUTH_REQUIRED` ≠ 未登录）。
- 2.0.0 — 基础搜索流程。

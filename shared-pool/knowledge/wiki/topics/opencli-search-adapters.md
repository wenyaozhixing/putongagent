# OpenCLI 搜索 adapter（含 bing / baidu 私有 adapter）

> 置信度：高（本机实测） | 来源：`~/.opencli/clis/{bing,baidu}/search.js` + `~/.opencli/sites/{bing,baidu}/notes.md` + 实跑输出 | 最后更新：2026-11-06

> **适用范围（2026-11-08 补）**：本文只讲 **opencli**（`~/.opencli/clis/`、176 站）。平台已内置 `common/webcli/`（20 站、零依赖、MCP 工具 `web_search`），两套 adapter 格式**互不兼容**——把这里的 `scripts/opencli/*.js` 复制进 `~/.webcli/clis/` 只会报 `Cannot find package '@jackwener/opencli'`。webcli 侧看 `skills/search/SKILL.md` 2.5.2+。

## 两层结构

- **opencli 本体**：一个 CLI，站点能力按 adapter 拆在 `~/.opencli/clis/<site>/<command>.js`，用 `opencli list -f yaml` 看有哪些站点、`opencli <site> <command> -h` 看实时参数。
- **搜索路由**：站内搜索的站点选择与调用预算由 `search` / `smart-search` 决定（用户点名站点就用它；没点名选 1 个 AI 源 + 必要时 1~2 个专用源）。

通用搜索引擎一览：`google`、`duckduckgo`、`brave`、`yahoo`、`web`、`bing`、`baidu`（后两个是本机自建私有 adapter）。

## 私有 adapter：为什么不进 opencli 官方包

`~/.opencli/clis/` 属用户私有目录，**opencli 自身升级不会覆盖**，适合放自建站点。换机或给别的 Agent 用时，从共享池 `scripts/opencli/` 复制回 `~/.opencli/clis/<site>/search.js` 即可；站点记忆（`notes.md`、`endpoints.json`、`verify/`）写在 `~/.opencli/sites/<site>/`。

## bing search

```bash
opencli bing search "关键词" --limit 10 -f yaml
```

- 匿名会话**固定 10 条/页**：`count=` / `first=` 被站方忽略，翻页会被打回第一页，所以 `--limit` 上限就是 10。这是站方限制，不是实现取舍。

## baidu search

```bash
opencli baidu search "关键词" --limit 20 --time w --resolve-url -f yaml
```

- `--limit` ≤ 30（每页 10 条，`pn=0,10,20` 翻页）；`--time d|w|m|y` 时间筛选；`--resolve-url` 把 `www.baidu.com/link?url=` 解析成真实地址（默认关，省时也少风控）。
- 坑：`gpc` 时间参数要**秒级** epoch，毫秒值会静默过滤掉几乎全部结果。

### 广告过滤（三类，默认全滤）

百度把付费单元混在同一条 `#content_left` 流里，**只有一部分带 `data-tuiguang`**，只挡它就会漏。实测（query=`英语培训班 价格`）漏过的三类：

| 类型 | 识别特征 | 实测样本 |
|---|---|---|
| 老式推广 | `[data-tuiguang]`、`[class*=tuiguang|ec_ad|ec-ad]`、小号「广告/推广」标签 | — |
| 百度自家商业卡 | `tpl` 标记：`note_lead`（精选笔记）、`fw_*`（精选服务/惠生活）；另有 `recommend_list`、`brand_*`、`ad_*`、`ec_*` | id=1 `tpl=note_lead`、id=4 `tpl=fw_on_newsite_three_san` |
| 商业落页域名 | `localsite.baidu.com`（知了爱学 / 商家页）、`mbd.baidu.com/newspage/data/dtlanding*`（信息流落地页）、`recommend_list.baidu.com` | id=6 dtlanding、id=7 localsite/site |

- 默认全过滤，`--include-ads` 保留（排查误杀时用）。
- 附带修掉的坏行：卡片 `mu` 属性字面量 `"null"` 不再当成 URL（以前会吐出 `url: "null"`）。

### 风控：`wappass` 安全验证

- 广告密集的词（英语培训、雅思培训、装修报价这类）连查数次，百度会把页面跳到 `wappass.baidu.com` 安全验证。
- 症状容易误判成「adapter 解析坏了」：页面有 `#content_left` 但没有可解析结果。判据是 `location.href` / 正文命中 `wappass`、`安全验证`、`请输入验证码`。
- 处理：报错信息直接点名 wappass，交人工在浏览器过一次滑块再重试；**不连试、不重试**。同话题的商业词之间留几十秒间隔。

## 相关

- 电商硬反爬（淘宝/天猫/1688）路线见 `skills/search` 的「电商/浏览器抓取路线」。
- adapter 修复流程见 `opencli-autofix`（`--trace retain-on-failure` 出 trace 再改）。

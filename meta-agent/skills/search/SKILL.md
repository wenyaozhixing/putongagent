---
name: search
version: 2.1.0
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

## 电商/浏览器抓取路线（硬目标必读）

用 opencli 抓电商页面时，先按站点分类选路线：

| 目标站点 | 路线 |
|---|---|
| 淘宝 / 天猫 / **1688** / 阿里系（硬反爬） | **先读 `opencli-humanize`，走 `humanize search`**；禁止直接用裸 `opencli <site> search` |
| 京东 / google / bing 等确定性站点 | 裸 `opencli <site> <command>` |

三条纪律：

1. **串行 + 冷却**：同一 Chrome 内两次电商查询间隔 ≥30~60s；禁止多站点、多查询并行发出。
2. **命中拦截立即停手**：URL 出现 `_____tmd_____/punish` 或 `x5sec`，或返回 `AUTH_REQUIRED` / `EMPTY_RESULT` 时，先 `opencli <site> whoami` 判定会话；**`AUTH_REQUIRED` ≠ 未登录**，不得当作"未登录"上报。滑块类拦截交人工过验证，不连试、不重试。
3. **查不到就记缺口**：不换站点硬打同一信息，不编造价格或供给。

## 失败

搜索不到、来源冲突或工具不可用时，明确记录缺口，不编造结果。

## 变更记录

- 2.1.0 — 新增「电商/浏览器抓取路线」：硬目标强制走 `humanize`、串行冷却、反爬命中分诊（`AUTH_REQUIRED` ≠ 未登录）。
- 2.0.0 — 基础搜索流程。

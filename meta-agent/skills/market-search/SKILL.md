---
name: market-search
version: 1.0.0
category: ops
level: L1
description: 在智能体市场里搜有没有现成的 Agent，再决定「装一个」还是「自建」。当用户说「有没有能帮我做 X 的」「这个能不能直接装一个现成的」，或你需要先判断该走市场还是 create-agent 时用本技能。
inputs:
  - query（用户原话里的关键词，越短越好）
  - 可选 category（如 office / content / engineering / ai）、tag、sort（hot|new）
outputs:
  - 最多 8 条候选：标题、slug、分类、免费与否、是否已装、一句话简介；没有就明确说「没有」
dependencies:
  - 平台服务在跑（地址取 `PROTO_AGENT_API_BASE`，缺省 8091；桌面版端口随机时用 `--base`）
next_skills:
  - create-agent
---

# Market Search

先搜市场，再决定装还是建。**搜索本身是只读的**，不会安装任何东西。

## 一条命令

```sh
node <本技能目录>/scripts/search.mjs "<关键词>" [--limit 8] [--category office] [--sort hot]
```

例：`node .../search.mjs 做PPT`、`node .../search.mjs 画图 --category design`。

## 怎么用结果

1. **先报最像的 1~3 个**：`名字（slug）｜分类｜免费｜一句话`。不要念整段 summary。
2. 说明「装到本机和自己建的没有区别：能对话、能改、能自进化」，并给入口：设置 → 智能体市场 → 搜同一个词 → 详情页安装。
3. 用户问「装哪个」时按具体差异讲（一个偏出图、一个偏视频），不要笼统说「都挺好」。
4. 没有匹配 → 换更短的关键词再搜一次；仍然没有就直说，然后转 `create-agent` 自建。
5. 结果里标了 `已装：xxx` 的，告诉用户「你已经有这个了，叫 xxx」，别让他重复装。

## 边界（别越界）

- **不替用户点安装**：撞名要用户选 replace / rename / abort / merge，那是他的决定。
- 搜索匹配 ≠ 官方推荐：说清楚「这是按关键词搜出来的」，不排名、不夸大。
- 市场关闭时命令会报 `market_disabled`：告诉用户去设置里开启，不要说「市场坏了」。
- 单价现在是 0（免费常态）；付费与提现未启用，别提「靠它赚钱」。

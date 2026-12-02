---
name: llm-wiki-ops
version: 2.0.0
category: meta
description: 管 Agent 自己的知识库（knowledge/）：查、入库、整理、判冲突、标过期。写明两套并存约定（结构化 yaml 与散文 md）、索引怎么记、什么该进记忆而不是知识。当用户说「把这个记进知识库」「以前那份资料在哪」「两条资料打架了」「知识库整理一下」时用本技能。
inputs:
  - 要查的问题 / 要入库的资料（原文出处必须能给出：URL、文件、命令输出）
  - 目标 Agent 工作区（缺省 = 自己）
outputs:
  - 一篇带出处与时间的 wiki 文档（按主题落目录），或一次明确的「不入库」判定
  - 索引一行 + 变更记录一行
dependencies:
  - knowledge/wiki/（结论）、knowledge/raw/（原文与溯源）
  - knowledge/wiki/wiki_index.md（索引）、knowledge/wiki/log.md（记账）
next_skills:
  - self-learn
  - self-audit
---

# Knowledge Ops（knowledge/ 的查、入、整、判）

## 1. 先知道平台读的是什么

Agent 的知识库在 `knowledge/` 下，**两套约定并存，平台都读**：

```text
knowledge/wiki/<uuid>.yaml   平台自己写的结构化条目（id / title / statement / evidence）
knowledge/**/*.md            元智能体技能教 Agent 写的文档（按主题分目录的散文，没有 frontmatter）
```

散文文档没有 `id` / `title` 时，平台按「一级标题 → 标题、第一段 → 结论、相对路径 → id」投影成一条知识，并标 `kind: "doc"`。
**含义**：目录结构就是你的索引，一级标题就是条目标题——这两样乱写，知识就等于不存在。

## 2. 查询（先索引，再回源，别全盘 grep）

```sh
cd "$AG"
grep -n "<关键词>" knowledge/wiki/wiki_index.md          # 1. 先看索引有没有这一条
grep -rln "<关键词>" knowledge/wiki | head              # 2. 命中文件
sed -n '1,60p' <命中的文件>                              # 3. 读结论
grep -rn "<同一事实>" knowledge/raw | head              # 4. 回源：原始资料里是不是这么说的
```

**判据**：索引里没有、只有正文里有的知识，等于查不到。查到结论必须能顺着第 4 步回到原文，否则标「未溯源」。

## 3. 入库（三步，缺一步都不算入库）

1. **原文进 `knowledge/raw/`**：能贴原文就贴原文；不能贴就写清出处（URL + 抓取时间 + 用了哪条命令）。
2. **结论进 `knowledge/wiki/<主题>/`**：一篇只回答一个问题；开头写清结论，随后写依据与边界；末尾写**出处与时间**。
3. **索引与记账各加一行**：

```sh
# wiki_index.md：- <标题> — <一句话结论> — <相对路径>
# log.md：       <日期> <动作：新增/修订/废弃> <标题> <为什么>
```

## 4. 判断（三条真实分支）

```text
用户相关的事实、偏好、约定            → 写 memory/，不进 knowledge（knowledge 是给任务复用的知识）
能被别的任务复用的技术事实、平台行为   → knowledge/wiki
只是一次性过程记录、结论还没有          → knowledge/raw 或 experience/，别硬写成知识
```

**冲突处理**：两条资料打架时不允许静默覆盖——
- 都可信但口径不同（版本、环境不同）→ 两说并存，各自标适用范围；
- 明显一条过时 → 旧条目标 `status: stale` 并写明被哪条取代，保留原文以便回溯；
- 无法判断 → 标 `unresolved`，把两份证据都留下，别猜。

## 5. 整理（定期，别频繁）

```sh
ls knowledge/wiki/*/ | head -30       # 主题是不是太碎（一篇一个目录 = 太碎）
grep -L "出处\|来源\|http" knowledge/wiki/*/*.md | head   # 没写出处的条目
```

- 同一主题散落三篇以上 → 合并成一篇，旧文在 `log.md` 记一笔去哪了。
- 结论被证伪 → 改成 `stale` 或直接修正，别留两份互相矛盾的正文。
- 合并/改写属于资产变更，走 `self-maintain` 的 learn 侧，不要顺手大改。

## 6. 验收

- 抽查任意一条：能从 `wiki_index.md` 找到它，再从它末尾的出处回到 `raw/` 原文。
- 新增条目在 `log.md` 有一行，且日期与内容是本次的。
- 没有把用户偏好写进 `knowledge/`（那属于 `memory/`）。

## 7. 已知坑

- 只写结论不写出处 → 下次没人敢用，等于没写。
- 用 `wiki_index.md` 当正文 → 索引膨胀后没人读；索引只留一行。
- 拿 `raw/` 直接当结论 → raw 是证据不是结论，口径未定的原始资料会误导后续任务。

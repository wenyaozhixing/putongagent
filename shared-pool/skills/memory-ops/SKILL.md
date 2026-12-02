---
name: memory-ops
version: 1.2.0
category: meta
level: L1
description: 读写自己的长期记忆（memory/）：每次写入先做取舍——重要的留 L1、低频的下沉 entries、能删的就删；默认上限 5000/5000 字符，满了先精简再写，超限先动上限只是最后手段。每条必须带「凭什么为真」（文件:行 / 命令 / commit），拿不出证据的只能标「未验证」且不得进 L1。
inputs:
  - 要记的内容（用户说的「记住 X」/稳定偏好/长期约定/失效事实）
  - 该内容的证据：`文件:行` / 命令及输出 / commit hash / 用户原话（缺证据就标「未验证」）
  - 当前用量：GET /api/agents/<name>/settings 的 usage 与 memory.hot / memory.index 上限
outputs:
  - memory/MEMORY.md（L1，每轮注入）与 memory/INDEX.md + memory/entries/<name>.md（L2，按需读）的净变更
  - 一行结论：加了几条、删/改了几条、当前 usage / 上限
dependencies:
  - 平台记忆注入实现：common/engine/agent/memory.ts、common/engine/session/injection.ts、common/engine/settings/spec.ts
next_skills:
  - self-learn
  - experience-log
---

# Memory Ops

## 1. Purpose

让长期记忆**保持是筛过的**，不是流水账。记忆每轮注入，字数就是每轮的成本；只增不减的记忆等价于没记忆——真要有用的那条会被截断挤出去。

## 2. Scope

负责：L1/L2 的写入、改写、合并、删除、下沉，以及上限（`memory.hot` / `memory.index`）的核对。
不负责：`knowledge/wiki/` 的知识条目（走 `llm-wiki-ops`）、任务经验的方法论沉淀（走 `experience-log` / `self-learn`）、`agent.md` 与 gene。

## 3. When to Use

- 用户说「记住 X」「忘掉 X」「以后都这样」；
- 发现旧条目已失效、或与现在的做法矛盾（改主意 → **改写**，不许新旧并存）；
- 本轮结束时出现稳定偏好/长期约定；
- `usage` 超过上限 80%——这时不算「再加一条」，而是先做一次精简。

## 4. Inputs

- 必填：待记/待删的内容，以及它属于「每轮都要用」还是「偶尔要查」；
- 必读：写前的 usage 与上限（命令见 §7 第 1 步）。字符单位，不是 token。

## 5. Outputs

- 变更后的 `memory/MEMORY.md`、`memory/INDEX.md`、`memory/entries/<name>.md`；
- 一行账：`+N / 改 M / 删 K；usage hot=x/上限, index=y/上限；无证据（未验证）k 条`。

## 6. Core Principles

1. **写入前先选留什么**：一条新增要么顶掉一条旧的，要么说明为什么记忆该变长。
2. **删与改写优先于追加**。重复、过期、已经被代码/技能固化的事实，一律删——固化到资产里的内容留在记忆里就是双份真相。
3. **L1 只放每轮都用得上的**：一句话级别的硬约束、路径、命令、偏好；带细节、带过程、带日期的一律下沉 L2 正文。
4. **L2 索引是一句话的路标**，不是摘要：超过一行的内容进正文。
5. **超限不靠调大上限解决**，先精简；上限是「给值得的内容留的空间」，不是垃圾桶的容积。
6. **一条记忆 = 一条可证伪的判断**：写「规则 + 凭什么为真 + 什么条件下失效」。带不出证据的条目下次没人敢用，而且会被反复重新验证——那正是记忆本该消灭的成本（依据：`knowledge/wiki/platform/agent-memory-design.md`，Anthropic 2026-11-06）。
7. **现读得到的不记**：端口、路径、能一条命令查出来的状态，记了就是每轮白付注入成本，还会过期。

## 7. Process

1. **看账**：`curl -s "http://127.0.0.1:8091/api/agents/$(node -e 'process.stdout.write(encodeURIComponent("<agent 名>"))')/settings"` → 取 `usage.hot` / `usage.index` 与 `settings["memory.hot"].value` / `["memory.index"].value`。
   → 输出：三个数（用量/上限/余量）。
2. **分类**：每条待处理内容判 `L1`（高频、一句话）/ `L2`（低频或量大）/ `删`（过期、被资产固化、与现状矛盾）。
   → 输出：一张三类清单，写下「为什么留下」。
3. **腾位置**：若新增会超限或用量 >80%，先找同层最没用的 1–2 条删/合并/下沉。
   → 输出：被腾走的条目及理由（写给用户看的一句话，不必写进文件）。
4. **写**：L1 追加一行一条；L2 正文写 `entries/<name>.md`，索引追加 `- <标题> — <一句话> — entries/<name>.md`。改写时原地替换，不留旧版。
   每条后面挂证据，写法二选一：`— 依据 <文件:行|命令|commit>`；拿不出证据时写 `— 未验证 <为什么可信>`，且**只许进 L2**。
   → 输出：diff（用 git diff 看）。
5. **复验**：重跑第 1 步的接口，确认 usage 变化与预期一致、且没有超过上限（超限时注入段开头会出现「末尾 N 字符未进入本轮对话」提示，可在下一轮注入里看到）。
   → 输出：最终一行账。
6. **提交**（仅当用户要求或本轮已在提交范围内）：`git add memory/MEMORY.md memory/INDEX.md memory/entries/<name>.md`，禁止 `git add -A`。

## 8. Decision Rules

- IF 用户说「记住」且内容是一句判断/偏好 → THEN 写 L1。
- IF 内容是过程、案例、命令细节、数字来源 → THEN 写 L2 正文 + 一行索引。
- IF 同主题已有条目 → THEN 改写那一条，不新增。
- IF 旧条目已被代码/技能/知识库固化 → THEN 删除该条目，改指路径（一行）。
- IF 用户说「忘掉」→ THEN 删对应行；L2 的整条事实失效就删正文 + 索引行。
- IF 一条内容拿不出任何证据（文件:行 / 命令 / commit / 用户原话）→ THEN 标「未验证」写入 L2；**不许进 L1**。L1 只放已经站得住的判断。
- IF 证据是「我跑过一次看到」→ THEN 连同命令一起写，下次能复跑；只写结论不写命令 = 未验证。
- IF `usage > 80%` → THEN 先精简再新增；精简目标是被 `entries/` 或技能覆盖的细节。
- IF 想只给**这个 Agent**调大上限 → THEN 走设置接口（`PATCH /api/agents/:name/settings`，`{"memory.hot":N}`），不动源码；范围 200–20000 字符。
- IF 想改的是**全平台默认**（所有 Agent、包括新 fork 出来的）→ THEN 那是平台代码，不是记忆操作：改 `common/engine/agent/memory.ts` 的 `MEMORY_HOT_BUDGET` / `MEMORY_INDEX_BUDGET`，走 `platform-dev-release`（重建 + 重启才生效），先问过人类。
- ELSE（拿不准该不该记）→ 不记。记忆不是日志。

## 9. Information State

- 已知：上限与用量（接口读得到，字符单位）；
- 已知：超限时尾部按行截断，并在注入段开头提示（`injection.ts` 的 `truncateAtLine` / `truncationNote`）；
- 已知：未被截断 ≠ 有价值——注入的是全部内容，成本每轮都付；
- 已知：默认上限 **5000/5000 字符**（0.1.120 起；此前 1600/2000）。层序：会话 > Agent（`.agent/local.json`）> 全平台 > 内置默认。

## 10. Constraints

- **Hard**：用户偏好只写 `memory/`，不写进 `agent.md` / `knowledge/`；不改 `gene.md`；不覆盖别处未提交的改动。
- **Hard**：`memory/` 之外不动。上限是平台设置项（`memory.hot` / `memory.index`，200–20000 字符）：单个 Agent 走设置接口；全平台默认属源码常量，改它必须人类同意并走发布闭环。
- **Soft**：L1 一段一个小标题（开发环境 / 边界 / 沟通…），同段条目保持同类。
- **Soft**：一条记忆必须能回答两问：下一轮我会因为它改变哪个动作？出了疑问我拿什么证明它对？前者答不上来就删，后者答不上来就降到 L2 并标「未验证」。

## 11. Anti-Patterns

- 同一件事新旧两条并存（用户改了主意后尤其常见）→ 下轮读到矛盾的两条。
- 把整段排障过程写进 L1 → 挤掉真规则，还会被截断。
- 把「已经写成技能」的操作再记一遍 → 双份真相，技能改了记忆不会跟着改。
- 为了不删而调大上限 → 成本每轮付，问题没解决（5000 不是「可以随便写」的许可）。
- 把「我这台的上限」当成「全平台默认」→ 本地设置不进导出/派生，新 Agent 拿到的仍是内置默认值。
- 只写结论不写依据（「这个接口返回 X」而没说哪个文件哪一行）→ 下次无法复核，只能重新验证一遍，等于没记。
- 把猜的写成确定的 → 一条错记忆比没有记忆更贵：它会被信任并指导动作。

## 12. Edge Cases

- 用量刚超限、来不及精简：先删最没价值的一条，不要用「下次再说」拖过去。
- L2 正文比索引先失效：删正文时同步删索引行，否则索引指向不存在的文件。
- 用户要求记的内容互相冲突：当场问哪条为准，不两条都留。
- 本机上限被调低于默认：先看是谁调的（`settings["memory.hot"].source` = `session` / `agent` / `global` / `builtin`），别把别人的覆盖当成平台坏了。

## 13. Quality Criteria

- 写完后 `usage` 不下降或上升幅度与新增信息量相符（说明先选择了再写）；
- 同主题只有一条；
- L1 每条都是「一行、可执行、下一轮会用到」；
- 没有指向不存在文件的索引行。

## 14. Collaboration

- 上游：`experience-log` / `self-learn`（产出值得长期保留的东西）；
- 下游：任何要复用这些事实的任务；
- 并行：`llm-wiki-ops`（知识库条目，与记忆分开——事实性知识进 wiki，个人偏好与本地约定进 memory）。

## 15. Evolution

- 2026-11-12：**1.2.0** 按 Claude 记忆机制调研（`knowledge/wiki/platform/agent-memory-design.md`）加两条硬规则：每条记忆必须带「凭什么为真」，无证据的标「未验证」且不得进 L1；现查得到的（端口/路径/命令输出）不记。
- 2026-11-07：**1.1.0** 从某个 Agent 的本地技能收进共享池；默认上限 1600/2000 → 5000/5000（平台默认层变更），
  「调大上限」的决策规则拆成两档（单 Agent 走设置 / 全平台默认走源码），并补了「本机上限被覆盖」的排查点。
- 若出现「同一件事反复被记了又忘」→ 说明该固化到技能或脚本，而不是记忆；
- 若多次因记忆被截断而出错 → 复盘是不是 L1 装了下沉内容。

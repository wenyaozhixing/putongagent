---
name: code-index
version: 1.3.1
category: capability
description: 给任意（大）项目在项目目录下建一份可维护的内容索引。主路径是 agent 先看项目摘要（brief）、自己把问题翻成 2~5 路探针（plan）一次查完，再把答案教进地图（teach）——任何功能/界面元素 ≤5 次工具调用落到文件与行。
---

# Code Index

## 负责 / 不负责（Scope）

**负责**：把「一句人话需求」映射到「文件 + 行 + 符号」，一次工具调用命中；索引落在项目自己的 `.codeindex/` 里（随仓库走、可 git 提交），支持增量维护。

**不负责**：

- 跨文件语义推理（"为什么这么设计""这个 bug 根因是什么"）→ 走 `diagnose` / `understanding` 类技能；
- 验证改动是否正确 → 走 `verify` / 测试；
- 替代编译器、类型检查、LSP 的精确跳转（它给的是**候选**，精度到文件+行，不做类型解析）。

判据：问句形如「X 在哪 / 要改 X 动哪些文件 / X 是谁调的」，用它；问句形如「X 为什么坏」，先定位再换技能。

## 输入（Input）

| 类型 | 内容 | 说明 |
|---|---|---|
| Required | `--root <项目根>` 或 cwd 是项目根 | 有 `.git` 时按 `git ls-files` 走（自动尊重 `.gitignore`）；没有就按内置规则遍历 |
| Required | 一句需求（中文/英文/混写都行） | 越像人话越好，`find "后台任务跑完怎么回调会话"` |
| Optional | `--in 路径` / `--limit N` / `--json` / `--no-map` | 收敛范围、机器可读、跳过语义地图做归因 |
| Optional（plan） | `--p <kind>:<值>` 多条 / `--q "<原问题>"` / `--ctx N` / `--file plan.json` | 探针列表、用来判罚与走地图、命中处上下文行数、JSON 批量 |
| Derived | 语言、路由、i18n 文案表 | 从文件后缀、路径、locale 文件自动推断，不需要配置 |

**索引覆盖**：30+ 语言扩展名（ts/tsx/js/mjs/py/go/rs/java/kt/swift/cs/rb/php/vue/astro/md…）；二进制与 `node_modules/dist/.git` 之类目录跳过。

## 一次性接入（Process 0）

> **路径约定**：下文 `<池根>` = 平台共享池根（注入里「元资产引用 → 位置」那行给的绝对路径，通常是
> `<数据根>/shared-pool`）。池技能**没有副本在工作区**，所以一律用 `<池根>/skills/<name>/scripts/…`；
> 写 `node skills/<name>/scripts/…` 是相对工作区解析的，必报 `MODULE_NOT_FOUND`（2026-11-12 实测）。

```bash
node <池根>/skills/code-index/scripts/code-index.mjs init --root <项目根>     # 幂等；702 文件约 1.7s
```

`init` 顺手做两件事：建索引；把「先查索引 + 没命中就 teach」这段规矩写进仓库里的 `AGENTS.md`（有 `CLAUDE.md` / `.github/copilot-instructions.md` 时同步写），标记块可重复刷新，`--no-hook` 关掉、`hook --check` 校验。**这一步决定「agent 知不知道有这个索引」**：不写进工程，只有读过本技能的 agent 会用。

产物：

```
<项目>/.codeindex/
  files.json  post.json  graph.json   # 机器部分，可随时重建（默认被 .gitignore 忽略）
  map.md        # 人/AI 积累的「需求 → 文件」，**要提交**
  aliases.json  # 项目黑话 → 英文标识符，**要提交**
```

`.codeindex/.gitignore` 已生成：只放行 `map.md` / `aliases.json`，其余不入库（避免每次 commit 换几 MB 二进制）。

## 闭环：越用越快（核心）

三件事合起来才是"越用越快"，少一件就退化成一次性 grep 替代品：

| 环节 | 谁做 | 怎么保证 |
|---|---|---|
| 用 | agent | 定位第一动作是 `brief` → `plan`（自己的探针），命中就停下读那几行，不先全仓搜 |
| 新 | 机器 | `brief`/`plan`/`find`/`explain`/`impact` 之前自动增量同步（mtime+size 比对），**不用人工 `sync`**；删文件也自动摘 |
| 准 | agent 一行 | 没命中/答错 → `teach "<你怎么问的>" <文件>[:行] "说明"`：写进 `map.md` 并**当场复测排名**，下次同一问法直接置顶 |

`teach` 的两个要点：

- 键是**你会怎么问**（"点一下弹出来的那个设置浮层"），不是文件描述；同一句重复 teach 是"改主意"，覆盖旧行；
- 只有 `.codeindex/map.md` 和 `aliases.json` 需要进 git —— 它们是唯一"用一次就更准一次"的部分，机器部分随时可重建。

**确实会变快的是**：命中率与步数。平台仓库实测 21 条真实问句：冷启动 20/21 在前三，教 1 行 → 21/21（`regress.mjs --learn` 可复跑）；同一批问题改用 `plan` 后第 1 名命中从 4/10 提到 8/10。省下的是模型往返（≈8s/次）与读文件那一步（`--ctx`），不是那 0.2s 的查询。

**不会变快的是**：单次 `plan`/`find` 的延迟（~150–300ms，含进程启动，基本恒定）。它随规模线性变化，不随使用次数变化；指望它"越用越快"到毫秒级是错的方向。

## 主路径：agent 决定怎么查（brief → plan → teach）

纯词汇检索的天花板很硬：问句说「打包导出」，代码里叫 `exportAgent`，词面零交集，`find` 只能给一堆弱候选。
缺的不是词表而是**翻译**：只有模型知道「打包导出」= `export` + `zip` + `transfer`。
所以主路径把翻译交给 agent、把检索交给索引——这也是本技能区别于 grep 的地方。

| 步 | 谁做 | 命令 | 耗时 |
|---|---|---|---|
| 1 | agent 看摘要 | `brief --q "<问题>"` | 0.1s · 2~4KB |
| 2 | agent 写 2~5 路探针，一条命令并行执行 | `plan --q "<问题>" --p sym:… --p path:… --p word:… --ctx 3` | 0.1~0.3s |
| 3 | 读命中行/上下文，确认后教一行 | `teach "<问法>" <文件>:<行> "说明"` | 0.05s |

**预算：一次定位 ≤5 次工具调用**（1 brief + ≤3 plan + 1 read）。第 3 次 plan 还不中，就 `brief --in <目录>` 收窄或**换探针种类**，不要加同类探针试运气。

### 探针：把问题拆成「索引查得到的线索」

| kind | 什么时候用 | 例子 | 权重 |
|---|---|---|---|
| `pin` | 已经知道大概在哪个文件（最省一步） | `pin:common/server/restart.ts:88` | 6 |
| `sym` | 猜得到函数/类/方法名 | `sym:retitleAgent` | 3 |
| `ident` | 记得确切字面量（带标点也行，按词边界） | `ident:session-search` | 2 |
| `regex` | 记得命名规律但记不准全名 | `regex:(notify|resume)\w*Session` | 1.8 |
| `path` | 只知道模块/目录 | `path:engine/job` | 1.5 |
| `word` | 纯人话/中文（i18n 文案反查自动生效） | `word:后台任务 跑完 回调 会话` | 1.2 |
| `route` | 问接口/端点 | `route:sessions` | 2.2 |
| `map` | 自动加：问句命中 `map.md` 里已确认的答案 | — | 3.5 |

合并规则：每路内部归一化 → 按权重相加 → 再乘**探针覆盖数**（多路都指向同一文件 > 单路最高分）；测试/文档/配置按问句类型降权。
一条 `plan` 等于并行做 5 次 grep，但只花一次往返。

### 怎么选探针（agent 的判断步骤）

1. 问题里有英文标识符/驼峰 → 直接 `sym` + `ident`（最准）；中文黑话先想它在代码里叫什么（「派活」→ `dispatch`/`peer`/`delegate`）。
2. 界面元素 → `word` 用界面上的字（i18n 会把它翻成 key 和英文文案），再补一路 `ident` 猜 class 名（`session-search`）。
3. 知道模块不知道文件 → `path:<目录>` + `word:<功能词>`，两路交叉。
4. 问接口 → `route:<路径片段>`，或 `path:server/routes`。
5. 已经 `ls`/`rg` 出文件名 → `pin:<文件>:<行>` 定行，别再猜。
6. 第一步不知道从哪下手 → `brief --q` 看「地图命中」和「目录簇」，先拿结构线索。

### 输出长什么样

```
$ node <池根>/skills/code-index/scripts/code-index.mjs plan --q "继承出来的 agent 名字在哪里改" \
    --p sym:retitle --p ident:retitleAgentMarkdown --p path:engine/agent --p word:名字 改名 --ctx 2
q: 继承出来的 agent 名字在哪里改   5 探针 · 706 文件 · 143ms
探针: sym「retitle」→1文件 · ident「retitleAgentMarkdown」→5文件 · path「engine/agent」→250文件 · word「名字 改名」→201文件
1. common/engine/agent/repository.ts:503  retitleAgentMarkdown  [12.79]  sym:sym~ ident:def word:word
      502:  */
   >  503: export function retitleAgentMarkdown(content: string, name: string): string {
      504:   const sourceTitle = /^# (.+)$/m.exec(content)?.[1]?.trim();
```

- 每条命中带「哪几路探针打中」（`sym:sym~` = 符号前缀命中，`ident:def` = 字面量在定义行）；
- `--ctx N` 直接把命中处上下 N 行打印出来，省掉一次读文件；
- 探针那行给每路的命中文件数，用来判断「是哪一路没起作用」。

### 批量/脚本形式

`plan` 也接受 JSON（`--file plan.json` 或 `--file -` 从 stdin），便于一次写好一组问题：

```json
{ "q": "升级时哪些文件会被覆盖", "ctx": 2, "limit": 8,
  "probes": [{"kind":"sym","v":"isUpstreamCommit"},{"kind":"word","v":"升级 覆盖 保留"},{"kind":"path","v":"engine/agent","w":1}] }
```

## 兜底路径：`find`（无模型 / 脚本 / CI 环境）

下面这套是**没有 agent 参与**时的单命令路径：一句人话直接查，命中率不如 plan（实测见「评估标准」），但零判断、可脚本化。

## 日常循环（Process 1）

**第 1 步 · 问一次**

```bash
node <池根>/skills/code-index/scripts/code-index.mjs find "会话搜索框" --root <项目根>
```

输出 `文件:行 [分数] 符号` + 命中行原文 + 下一步建议（`explain` / `impact`）。默认 6 条，命中即停。

**第 2 步 · 读命中行，不对再收敛**

```bash
find "任务日志" --in common/engine/job     # 已知大概范围
find "重启" --limit 10 --json              # 机器读，自己排序
```

**第 3 步 · 教会它（不中或答案不对时，只加一行）**

```bash
node <池根>/skills/code-index/scripts/code-index.mjs teach "后台任务跑完怎么回调会话" common/engine/job/waiter.ts "轮询进程结束→拼通知→回调"
node <池根>/skills/code-index/scripts/code-index.mjs teach "会话搜索框" common/ui/src/app.tsx:1355 "侧栏搜索框"   # 带 :行 就钉到这一行
node <池根>/skills/code-index/scripts/code-index.mjs alias-add "派活" "dispatch,peer,delegate,task"    # 领域黑话（代码里根本没有这个词）时才需要
```

`teach` 的键是**你会怎么问**，不是文件描述；同一句重复 teach 是"改主意"，会覆盖旧行而不是堆两行；写完当场复测排名，不理想它会直说。带 map 命中直接顶到最前（+45 分），所以 3~5 行就把最常问的几件事锁死。`map-add` 还在（只写不复测，脚本里批量补行时用）。

**第 4 步 · 复测**

```bash
node <池根>/skills/code-index/scripts/regress.mjs --cases <池根>/skills/code-index/cases/<项目>.json --top 3   # 现在的命中率
node <池根>/skills/code-index/scripts/regress.mjs --learn                             # 验证「教一行就变准」的闭环
```

## 其余命令（按需，不是流程的一部分）

| 命令 | 用途 |
|---|---|
| `brief [--q "问题"] [--in 目录] [--depth 2]` | **主路径第 1 步**：项目摘要（目录簇/高频标识符/路由/地图已确认答案），2~4KB、0.1s |
| `plan --q … --p <kind>:<值> … [--ctx N] [--file plan.json]` | **主路径第 2 步**：多路探针一次执行并合并排名（也可 `--file -` 走 stdin JSON） |
| `explain <符号\|文件>` | 定义位置 + 谁引用它 + 它引用了谁 + 近期 git 提交 |
| `impact <文件\|符号>` | 改这里波及哪些文件，按跳数分组，列出该先跑哪些测试 |
| `routes [子串]` | 路由/端点表（方法 + 路径 + 定义处），问"接口在哪"时直接查 |
| `probe <文件> [行]` | 看某块实际进了索引的词与权重——命中异常时用它定位是抽取问题还是排序问题 |
| `teach "<问法>" <文件>[:行] ["说明"]` | **教一行**：写 `map.md` 并立刻复测排名（越用越准的入口，等价于 `map-add` + 验证） |
| `hook [--file F] [--check]` | 把「先查索引」的规矩写进 `AGENTS.md`/`CLAUDE.md`（幂等，只改标记块）；`--check` 供 CI |
| `stats` | `doctor` + 用法统计：问过哪些、哪些重复问仍不中、该教哪几条 |
| `doctor` | 规模/体积/新鲜度/无符号文件/语言分布体检 |
| `check` | 同 `doctor`，但索引过期时退出码 1（CI 或 git hook 用） |
| `sync` / `build [--full]` | 手动增量/全量重建（`find` 前会自动增量同步） |

## 输出（Output）

`plan` 的人类可读输出：`q: … 5 探针 · 706 文件 · 143ms` + 探针命中统计 → 每条 `文件:行 符号 [分数] 探针证据` → 命中行（`--ctx` 时是上下文块）→ `next:` 建议（教一行 / 加哪一路探针）。

`find` 的人类可读输出，固定三行结构：

```
q: 定时任务在哪创建   702 文件 / 5958 块 · 158ms
1. common/ui/src/views/schedules.tsx:14  [152.2]  path~schedule path~schedules sym~schedule
   101: * Per-Agent scheduled tasks. The page owns its data (like `Overview`) …
next: 读上面命中行 → 需要全局关系时 explain <文件> / impact <文件>
```

- 行首 `文件:行` —— 直接跳转的落点；`[分数]` 只在排序可疑时看（跨文件比较才有意义）；
- `why` —— 分数来自哪类证据（`path~` 路径 / `sym=` 符号 / `route` 路由 / `map「」` 地图），命中不对时据此判断是缺词还是缺地图；
- `--json` 输出 `{ query, files, chunks, ms, top: [{ p, at, sym, score, why, lines }] }`，给脚本/其他 agent 用。

退出码：`0` 有候选 / `2` 无候选 / `3` 没建索引 / `64` 用法错误。

## 示例（Examples）

**例 1 · 一次命中（口语问句）**

```
$ node <池根>/skills/code-index/scripts/code-index.mjs find "定时任务在哪创建"
1. common/ui/src/views/schedules.tsx:14  [152.2]  path~schedule sym~schedule
2. common/engine/schedule/scheduler.ts:7 [149.5]  path~schedule path~scheduler sym~schedule
```

两层答案一起给：界面页在前、引擎在后，读一眼就知道该动哪层。

**例 2 · 不中 → 教一行 → 钉到行**

```
$ node <池根>/skills/code-index/scripts/code-index.mjs find "会话搜索框"          # 冷启动：只在第 3 名，而且行不对
3. common/ui/src/app.tsx:74  [38.4]  sym~session
$ node <池根>/skills/code-index/scripts/code-index.mjs teach "会话搜索框" common/ui/src/app.tsx:1355 "侧栏搜索框"
已记一行：会话搜索框 → common/ui/src/app.tsx:1355
复测：第 1 名 common/ui/src/app.tsx:1355 · 96ms —— 下次同一问法直接命中
$ node <池根>/skills/code-index/scripts/code-index.mjs find "会话搜索框"
1. common/ui/src/app.tsx:1355  [83.4]  map「会话搜索框」
   1355: <div className="session-search">
```

`teach` 支持 `路径:行`：钉住之后每次都直接给这一行，不用再翻 3000 行的组件；复测不理想它会直说（补 `alias-add` 或换问法），不会让你以为教成功了。

**例 3 · 问的是影响面，不是位置**

```
$ node <池根>/skills/code-index/scripts/code-index.mjs impact common/server/restart.ts
起点: common/server/restart.ts
波及 1 跳 (4) · 测试 1: common/server/http.ts common/server/main.ts ...
建议先跑: common/tests/restart.test.ts ...
```

## 判断规则（Decision）

**IF 这是第一次碰这个项目** → `brief --q "<问题>"`：看目录簇、高频标识符、地图里有没有现成答案（0.1s，一条命令）。

**IF 问题里有可翻译的线索**（英文概念、模块名、界面文案、接口路径） → `plan` 一次带 2~5 路探针，`--ctx 3` 连上下文一起拿；命中就停在那一行，别再加调用。

**IF 命中且行内容对得上** → 直接读文件开工，顺手 `teach` 一行（成本 1 次调用，收益是下次 1 步命中）。

**ELSE IF 命中在同类目录但不精确**（如 `router.ts` vs `app.ts`） → 用 `--in <目录>` 再看一轮，别急着改词。

**ELSE IF 一条都不沾** → 按顺序排查，不要重复问同一个词：

1. `doctor`：索引是否过期/文件抽不出符号（`无符号抽取` 列表）→ 过期就 `sync`；
2. `probe <文件> <行>`：目标位置真有内容却搜不到 → 抽取/分词问题（bug，记下来）；
3. `alias-add`：命中了但明显是"近义词没翻译"（派活/改名/装配这类黑话）；
4. `map-add`：词都对、证据也都在，但排序把答案挤下去了（**这是最常见的情况，一行地图立刻解决**）。

**ELSE** → 换 `rg` 兜底（`rg -l "关键词" | head`），找到后再 `map-add`，让下一次回到 1 次调用。

**IF 问题是"这行代码谁在用/改了会炸哪"** → 不用 `find`，直接 `explain` / `impact`。

## 规则（Rules）

**Hard**

- 索引放**项目目录内** `<项目>/.codeindex/`，不写用户主目录、不写 `/tmp`（否则换机器/换 agent 就丢）。
- 只依赖 Node 标准库（可选 `git`/`rg`）；不装 npm 包、不调外部服务、不需要向量库。
- 不把机器索引提交进 git；`map.md` / `aliases.json` 必须提交。
- `map-add` 的答案必须是**人确认过**的文件（自己没验证过的映射不准写，否则地图会污染排序）。
- 单次 `find` 只用一次工具调用；不要 `find` 完再 `grep` 同一件事。

**Soft**

- 问句用真实说法（"XX 在哪""要改 XX"），别堆关键词——中文 bigram + 词典 + 文案反查就是为口语准备的。
- 中文项目先确认有没有 i18n locale 文件：有的话「中文提问 → key → 用 key 的组件」这条链自动生效，问 UI 类问题命中率明显更高。
- 大仓（>5000 文件）首次建索引变慢时用 `--root <子目录>` 分区索引，或加 `.codeignore`。

## 评估标准（Evaluation）

`scripts/regress.mjs` 把「人会怎么问」跑成命中率，判据是 **前 3 名内命中**（=「3 步内找到」）：

```bash
node <池根>/skills/code-index/scripts/regress.mjs --cases <池根>/skills/code-index/cases/self-improve-agents.json --top 3          # 带语义地图
node <池根>/skills/code-index/scripts/regress.mjs --cases <池根>/skills/code-index/cases/self-improve-agents.json --top 3 --no-map # 冷启动（归因用）
```

self-improve-agents 实测（706 文件 / 6699 块），**同一批 10 条问句**、都关掉地图（冷启动）：

```bash
node <池根>/skills/code-index/scripts/regress.mjs --cases <池根>/skills/code-index/cases/plan-self-improve-agents.json --top 3 --no-map  # 主路径（agent 写探针）
node <池根>/skills/code-index/scripts/regress.mjs --cases <池根>/skills/code-index/cases/self-improve-agents.json --top 3 --no-map        # 兜底路径（纯词汇）
```

| 场景 | 第 1 名 | 前 3 | 前 5 |
|---|---|---|---|
| **plan**（10 条问句 + agent 自己写的探针，冷启动） | 8/10 | **10/10** | 10/10 |
| find（同 10 条问句，冷启动） | 4/10 | 8/10 | 8/10 |
| find（21 条真实问句，冷启动） | 11/21 | 20/21 | 21/21 |
| find（21 条，教过 6 行地图） | 15/21 | 21/21 | 21/21 |
| find（9 条多语言 fixture：Java/C#/Kotlin/Go/C/Python，冷启动） | 4/9 | 9/9 | 9/9 |

**结论**：把「人话 → 代码词」这一步交给模型，前 3 名命中从 8/10 变成 10/10、第 1 名从 4/10 变成 8/10；
省下的是**往返次数**（一次 plan 抵 5 次 grep，且 `--ctx` 把读文件也并进去），不是单次查询的 0.2s。

耗时：`plan` 单次 0.15~0.3s（含 3~5 路探针 + 进程启动）；`brief` 约 0.1s；全量建索引 1.7s，增量按 mtime+size 只重算改动文件。

**达标线**：常用问句（团队反复问的那 20~30 件）在前 3 名内命中；达不到就是地图还没教够，不是继续调分数。

多语言方法级用例（`cases/multilang.json`，Java/C#/Kotlin/Go/C/Python 各一份小 fixture）：

```bash
node <池根>/skills/code-index/scripts/code-index.mjs init --root <池根>/skills/code-index/cases/fixture-multilang   # 首次
node <池根>/skills/code-index/scripts/regress.mjs --cases <池根>/skills/code-index/cases/multilang.json --top 3 --no-map
```

`cases/fixture-multilang/` 只是测试夹具，**不随模板/发行包发布**（那是测试数据的产物，不是能力）：跑这条用例前自己造一份小 fixture，或从技能源取。

实测 9/9 前 3 名，且命中符号是**方法名**（`CheckStock` / `refund_order`），不是文件头。

## 闭环验收（越用越准要能被验证）

```bash
node <池根>/skills/code-index/scripts/regress.mjs --learn            # 冷启动(不用地图) → 自动 teach 失败项 → 再跑一遍
# 输出：教了 N 行，冷启动 x/n 前3 → 教后 y/n 前3，地图跑完自动恢复（不留污染）
```

判据：`y = n`（失败项全部收回前 3）才算闭环成立；`teach` 后仍不在前三 → 是问法和代码用词差太远，该补 `alias-add` 或改写问法，不是继续 teach。

## 通用性（Generality）

不假设语言、不假设项目结构、不假设有 git。硬依赖只有：文件系统 + Node ≥18（GBK/Big5 解码用 `TextDecoder`，官方 Node 包自带完整 ICU）。

| 维度 | 支持情况 | 做法 / 证据 |
|---|---|---|
| 语言 | 30+ 扩展名；**方法级**符号覆盖 TS/JS（`function`/箭头）、Python（`def`）、Go（含 `func (r *T) M` 接收者）、Rust（`fn`/`impl`）、Java/C#/Scala（修饰符+返回类型+方法，含 C# `[Attr]` 与单行方法体）、Kotlin（`fun`/`constructor`）、C/C++（定义式函数）、Ruby/PHP/Swift/Elixir | `DEF_RE` + `LANGSYM_RES`；`explain <文件>` 可直接验证抽到没抽到 |
| 编码 | UTF-8 优先，非法字节自动退 GB18030 / Big5 / latin1 | 国内 GBK 老项目的中文注释照样搜得到（实测：中文只在 GBK 注释里也能命中） |
| 版本控制 | 有 `.git` 走 `git ls-files`（自动尊重 `.gitignore`）；无 git 走内置遍历 + 黑名单 | 无 git 的 19 文件小项目、800 文件、8500 文件仓库都跑过 |
| 规模 | 8500 文件 / 59300 块：建索引 17s、`find` 0.2~0.4s、索引 46MB；上限 60000 文件 | 单文件上限 1.5MB；大文件按 250 行切块，不留空洞 |
| 提问语言 | 中文/英文/混写；中文靠 bigram + 内置黑话表 + **项目 i18n 文案反查**（有 locale 文件的项目自动获得"中译英"） | 没有 i18n 的项目，黑话只能靠 `alias-add` 教 |
| 目录结构 | 单仓、monorepo、子目录分区（`--root <子目录>`）、`--in` 收敛 | 平台仓库 = monorepo（common/ui/server/engine 四层）实测 |
| 非代码内容 | Markdown 标题切块、JSON/YAML/TOML 配置、SQL/Proto/GraphQL/Terraform | 文档块默认降权（问句带"文档/说明"时不降），避免文档压过代码 |
| 探针跨语言 | `sym`/`ident`/`regex`/`path`/`route`/`word` 都按同一套逻辑工作，语言只影响符号抽取 | 多语言 fixture 实测：`sym:CheckStock`→C# 方法行、`sym:total`→C 函数、`word:退款`→Go `RefundOrder` |

**不通用、要人工兜底的场景**（写清楚比藏起来有用）：

- **语义**：不做向量嵌入、不调模型。问句用词和代码完全对不上时（"流式输出" vs `streaming`）只能靠 bigram 字面 + 别名表，冷启动会漏。这是「零依赖 + 本地 + 0.2s」换来的。
- **重方言**：C++ 模板元编程、宏生成代码、OCaml/Haskell 复杂声明只能到文件级；动态拼接的 import/路由追不到。
- **超大单体**：>6 万文件截断；>1.5MB 单文件跳过，需 `--root` 分区。
- **自定义产物目录**：只跳过 `node_modules/dist/build/target/vendor` 等常见名，项目自定义目录要加 `.codeignore`。
- **排序偏好**：偏向"路径/文件名贴近问句"的答案；若团队习惯是名字完全无关的模块，必须 `map-add` 教一次。

## 元技能用法（把这一套搬到非代码资产）

这个方法不绑定代码：索引只认「文件 + 块 + 词 + 符号」，`--root` 指向任何目录即可（文档库、配置仓、日志归档、知识库）。
换领域时只换探针词：文档 → `word` 用标题词、`ident` 用文件名片段；配置 → `path` + `ident`（key 名）；日志 → `ident`（错误码）+ `word`（现象描述）。
三步不变：`brief` 看结构 → `plan` 用自己翻的词查 → `teach` 把答案写回地图。**「越用越快」的本质是这张地图在长，不是检索算法在变**——
所以任何领域想复用这套，先问自己两件事：① 答案能落到「文件:行」吗？② 确认过的答案愿意提交回仓库吗？都能，就照抄这三步。

## 协作（Collaboration）

| 场景 | 用谁 |
|---|---|
| 「这段功能在哪」第一次定位 | **本技能**（机器索引 + 语义地图） |
| 找文件/模型/日志这类**资源**（不是代码） | `smart-locate` |
| 命中了但要判断"这是不是真正该改的地方" | `entity-evidence` / 读代码 |
| 要跨文件解释调用链/影响面 | 本技能的 `explain` / `impact`，再交 `diagnose` |
| 沉淀"这个功能为什么这么实现" | `knowledge/wiki`（索引只记位置，不记理由） |

## 失败与已知限制

- **纯词汇检索的天花板**：中文黑话（"派活""装配""改名"）没进词表时冷启动会漏，靠 `alias-add` / `map-add` 补；不要指望它自己"理解"。
- **排序是启发式**：同类证据（符号/路径/路由/文案）合并打分，偶发"答案在第 4 名"，此时 `map-add` 一行比调参便宜。
- **不做类型解析**：同名符号、动态 import、反射拼出来的路径都追不到，`impact` 只是"文本级反向依赖"。
- **索引损坏不影响仓库**：删掉 `.codeindex/*.json` 重跑 `init` 即可；`map.md` 别删。
- 索引文件是 JSON，大仓可能到几十 MB——这是"零依赖、可重建"换来的代价，介意就分区索引。

## 变更记录

- 1.3.0 — **主路径改为「agent 决定怎么查」**：新增 `brief`（项目摘要 + 地图已确认答案 + 高频标识符，2~4KB）与 `plan`（agent 自己写 2~5 路探针，一条命令并行执行、按权重与探针覆盖数合并排名，`--ctx` 直接带上下文；支持 `--file plan.json` / stdin）。定位预算明确为 ≤5 次工具调用。同时修掉两个真 bug：`find` 自 1.2.x 起因 `terms` 类型不一致直接抛 `TypeError`（任何 `find` 都失败）；`ident` 探针不按词边界匹配（`JobWaiter` 命中 `JobWaiterOptions`）。符号抽取补 TS/JS **类方法**（`async forkFromRoot(...)` 之前完全抽不到，只能落到 class 行）。验收：10 条真实问句冷启动，前 3 名 8/10 → 10/10。
- 1.0.0 — 首版：四路证据（符号/路径/正文/i18n 文案）打分 + 倒排索引 + 语义地图 + 增量同步 + 回归脚本；支持 30+ 语言、任意项目根。
- 1.2.1 — 地图命中优先级修正：词面零命中时教过的文件也进候选（此前 `teach` 在「问法和代码毫无共同词」时等于没生效）；排序改为「教过的永远在前，分数只在同类内比较」；`teach` 遇到不在索引里的路径直接拒写（退出码 2）。
- 1.2.0 — 闭环补齐（"agent 知道 + 自动新 + 一人一行就变准"）：新增 `teach`（写地图并当场复测排名）、`hook`（把规矩写进 `AGENTS.md`/`CLAUDE.md`，`init` 自动执行）、`stats`（用法统计 + 该教哪几条）；`usage.jsonl` 记录每次查询（不入库，>512KB 自动截断）；地图键匹配改归一化（去空格/大小写，长中文问法不再漏）；`regress.mjs --learn` 一键验证冷启动→teach→复测；地图命中后不再重复提示 teach。
- 1.1.0 — 通用性修复：补 Java/C#/Scala/Kotlin 方法与 Go 接收者、C/C++ 函数的方法级符号抽取（此前这些项目只能定位到 class 行）；非 UTF-8 源码自动退 GBK/Big5；同行多候选按「方法 > 类型 > 声明」定名；`pickChunkSymbol` 以切块名优先；`regress.mjs` 支持相对 `_root`；新增多语言 fixture 用例 `cases/multilang.json`。
- 1.3.1 — 命令示例与 `--cases/--root` 夹具路径全部改成池根绝对路径（`<池根>/skills/code-index/…`）。原文 `node scripts/x.mjs`、`--cases cases/x.json` 都相对工作区解析，池技能无本地副本 → 直接抛错（2026-11-12 实测两种写法各失败一次）。

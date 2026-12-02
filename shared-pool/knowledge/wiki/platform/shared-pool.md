# 共享池与 Agent 的关系

> 置信度：高（代码 + 本机实测） | 来源：`common/engine/agent/reference.ts`、`shared-pool.ts`、`session/injection.ts`、`docs/详细设计/27-资产引用设计.md` | 最后更新：2026-11-06

## 一句话

平台级能力（`skills` / `knowledge` / `workflows` / `scripts` + 平台基因 `gene.md`）只有一份，放在共享池；
每个 Agent **缺省就引用它**——本地没有的从池里读，本地同名的盖住池，池改一次全平台下一轮生效。
身份（`agent.md`）、记忆（`memory/`）不共享。

## 池里有什么

`<数据根>/shared-pool/`（真源是平台仓库的 `shared-pool/`，随发行包分发）：

```text
shared-pool/
  shared-pool.yaml       # 只有 version: N 一行是元数据（改内容就 +1，判据仍是内容）
  gene.md                # 平台基因：全平台唯一一份，每轮注入到任何动作之前
  skills/<name>/SKILL.md
  workflows/<id>/workflow.yaml
  knowledge/wiki|raw/    # 通用知识（项目私有事实不进池）
  scripts/
  .pool-state.json       # 出厂基线：version + 逐文件 sha256（不进 git，不参与指纹）
```

目录里有什么就是什么，没有名单文件，也没有 `pool publish`。加一条共享能力 = 把目录放进去提交发版；
删掉 = 从目录里删掉提交。`skills` 会进每轮注入清单，所以要挑过；`workflows` / `knowledge` / `scripts`
按需读，默认全收。

## 读侧：缺省继承 + 本地优先

| 资产组 | 解析 | 本地同名时 |
| --- | --- | --- |
| `skills` | 本地 ∪ 池（逐条目） | 本地覆盖，池那份不列出 |
| `workflows` | 本地 ∪ 池（逐条目） | 本地覆盖 |
| `knowledge` | 本地根 + 池根两份并存 | 不覆盖，两个根都能读 |
| `scripts` | 池根 | 本地有同名文件则本地优先 |

- **不用挂 `asset_ref` 也照样继承**：`effectiveReference()` 缺省就返回「整组引用 shared-pool」
  （`reference.ts`）。只有显式 `asset_ref` 才有两个额外作用：记下收回引用时的池指纹（展示用）、导出打包时
  把池资产实打实装进包。
- 清单、正文、运行、界面全部走同一套解析（`resolveSkillDirs` / `resolveWorkflowDir` /
  `resolveKnowledgeRoots`），没有第二份实现。
- **注入只给「名字 + 20 字摘要 + 真实路径」**，不给正文（`injection.ts` 的 `referenceSection`）：清单是
  发现索引，正文按需 read。本地已有同名副本的技能不出现在「元资产引用」段里。
- 池内容进注入指纹（`session/assets.ts` 的 `poolInjectionSignature`）：池改了某个 `SKILL.md`、加了流程、
  多了一条「池里这些已经更新」，下一轮能力清单就重发——不需要谁跑同步命令。
- **本地副本落后于池时**会明说：「池里这些已经更新，你本地那份仍是旧版」。跟不跟是它自己的决定
  （`pool follow`）。

## 写侧：改仓库 + 发版，升级是 merge

```bash
agents.js pool                          # 看：位置、本机版本、安装包版本、内容指纹、清单
agents.js pool upgrade [--dry-run]      # 升：安装包 → 数据根（元智能体判断，可先 dry-run）
agents.js pool upgrade --theirs         # 本机没有基线时以安装包为准（用户确认没手改过）
agents.js pool follow <agent> [name...] # 让某个 Agent 的本地副本换成池版本（显式覆盖）
agents.js pool adopt <agent>|--all      # 收回引用：只删与池逐字节相同的副本
```

- **装**：数据根还没有池就整份拷一份并记基线（`installSharedPool`，启动路径）。有了就不碰。
- **升**：逐文件比「基线 / 本机现状 / 新版」——本机没改过就覆盖、新增、删除；本机改过或本机独有则
  原样保留并列进 `kept`（冲突，由人决定）。写盘是「临时目录拼好 + 一次 rename」，旧池整份备份到
  `runtime/pool-backups/`（留 3 份），`runtime/shared-pool.lock` 防并发。
- **判据是内容不是版本号**：`version` 忘了 +1 也照样能升，版本只用于显示与 drift 提示。

## 三条边界

1. **引用只有一层**：`asset_ref.pool` 恒指向池（池自己不是 Agent），不存在 A→B→C，也不会成环。
   fork 时 `materializeReference` 把池资产写成真文件并去掉引用（「完全复制、之后各走各的」）。
   **导出 / 导入语义相反（2026-11-06 定）**：包只带这个 Agent 自己的领域资产，平台能力（`self-improve`
   等）不进包、也不在每个 Agent 里留副本；装载机有池，装完照样自进化。导入门禁看「解析后能不能拿到」
   （包里或池里），`asset_ref` 原样保留。整机迁移 / 离线机才显式 `includeSystemAssets`，那种包自包含。
2. **本地优先 = copy-on-write**：要改某个共享技能就复制到本地改，从此由本地负责，池的更新不覆盖它。
   没有「就地改共享池」的通路（那会把一个 Agent 的领域习惯灌给全平台）。
3. **memory 不共享**：记忆是关于这个用户的事实；注入的记忆段只读自己的 `memory/`。

## 生命周期一览

| 动作 | 结果 |
| --- | --- |
| 新建 Agent（`POST /api/agents`） | 引用型：本地只有 `skills/meta-assets/` + `asset_ref`，池缺了直接建失败 |
| fork（继承） | 整份复制 + 池资产落地成真副本，副本里没有 `asset_ref` |
| 导出 / 导入 | 包只带自己的领域资产；平台能力由装载机的池提供，引用原样保留（整机迁移才自包含） |
| `pool adopt` | 复制型 → 引用型：逐字节相同的副本删掉，改从池继承 |
| `pool follow` | 显式把本地副本换成池版本（覆盖前名字写在屏上） |
| `pool upgrade` | 池发新版：全平台下一轮生效 |
| 逐 Agent 升级（`agents.js upgrade`） | **引用型只同步 `agent.md`**（身份文件不在池里）；技能/知识/流程随池，不走逐文件升级 |

## 池不在时

引用解析返回 null，本地那份照常工作，注入段回退，不抛错。**池不在 = 平台装残缺**：这样的机器导入
「包里没带自进化」的市场包会被门禁拒掉（它确实没有自进化入口），正确做法是把池补回来（重装，或从平台
仓库拷 `shared-pool/` 到数据根），不是让每个包各带一份。池名不允许是路径片段（`../..`、绝对路径、`.`、
`..`）：`asset_ref` 会随包和 fork 走。

## 排查

| 现象 | 原因 / 做法 |
| --- | --- |
| 池里新技能看不到 | 本地有同名旧副本（本地优先）→ `pool adopt` 清掉逐字节相同的、`pool follow` 显式跟随 |
| 注入里没有池那一段 | 池目录缺失 → 重装或从仓库拷 `shared-pool/`（此时装「包里没带自进化」的市场包会被拒） |
| 改了池但 Agent 没变 | 改的是数据根那份池而不是仓库（或没跑 `pool upgrade`）→ `agents.js pool` 看两处版本与指纹 |
| 升级后本机改动被覆盖 | 不该发生：本机改过一律进 `kept`。若真发生了，从 `runtime/pool-backups/` 整份盖回 |

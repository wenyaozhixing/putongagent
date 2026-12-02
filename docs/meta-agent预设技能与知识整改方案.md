# 元 Agent 预设技能与知识整改方案

> 状态：待决策（D1–D5）
> 日期：2026-11-02
> 范围：源码模板 `meta-agent/`、安装 payload `-dev/meta-agent/`、必要的平台确定性检查
> 关系：本方案以**当前模板实测状态**为基线。仓库根目录的 `meta-agent资产整改提升方案_拆解.md` 是上一轮评审的拆解，其中部分描述已与当前模板不一致（见 §9），执行时以本方案为准。

## 0. 结论

元 Agent 的预设资产呈现三个特征：

1. **运维类技能扎实**：`runtime-ops`、`schedule-ops`、`project-ops`、`backup-ops`、`job-ops` 都有真实命令、失败表和反模式。
2. **元认知类技能杂而重复**：27 个技能里存在孤儿、旧结构、职责重叠，且 15 个核心技能缺结构化 frontmatter。
3. **知识层薄且已漂移**：索引有死链，最有价值的平台文档没有进索引，部分平台事实仍停留在开发检出视角。

因此整改的主线不是“继续加能力”，而是：**先恢复可信度，再做技能收口，最后补真正缺的生命周期与安全能力。**

## 1. 基线数据

| 项 | 当前值 | 证据 |
|---|---:|---|
| Skill 数（不含 `_spec`） | 27 | `find skills -mindepth 2 -maxdepth 2 -name SKILL.md` |
| Workflow 数 | 2 | `self-evolve`、`self-maintain` |
| Wiki 内容页 | 15 | `find knowledge/wiki -mindepth 2 -name '*.md'` |
| 平台知识页 | 7 | `knowledge/wiki/platform/` |
| 缺 `inputs/outputs/dependencies/next_skills` 的技能 | 15 | 脚本逐项检查 |
| `wiki_index.md` 死链 | 2 | `entities/pi-coding-agent-runtime.md`、`topics/pi-integration-analysis.md` |
| 悬空技能引用 | 1 | `diagnose` 引用不存在的 `trace-forensics` |
| 含 `8091` 的技能/知识文件 | 13 | 见 §4.2 |

## 2. 目标与完成判据

**目标：让预设资产可信、可发现、可维护、可传播。**

完成判据（全部满足才算完成）：

1. 模板内零死链、零悬空技能引用：Markdown 链接、`Skill \`name\`` 引用、workflow 的 `skill:` 名称都能解析。
2. 每个 Skill 的 frontmatter 合法；核心技能有明确的 `inputs/outputs/next_skills`；每条 workflow 的 skill 步骤都能映射到唯一负责技能。
3. `knowledge/wiki/INDEX` 覆盖全部知识页，每页有 `status`、`last_verified`、来源；平台文档不再“存在但不可发现”。
4. 在安装态（不是开发检出）按 `agent.md` 原样跑通一条 workflow 到 `passed`，且只用预设知识就能找到端口、CLI、目录。
5. `gene.md` / `agent.md` / `self-improve` / 两条 workflow 的审批语义一致；`gene.md` 的 human gate 有机制保障，不只靠文字。
6. 至少一个子 Agent 完成 `audit → upgrade/merge → 复验`，证明预设能到达下游；源码模板与 `-dev/meta-agent` 的 `diff -rq` 为零。

## 3. 范围与边界

| 范围 | 归属 | 本方案怎么处理 |
|---|---|---|
| 源码模板 `self-improve-agents/meta-agent/` | 平台代码 | 直接改，随发布出去 |
| 安装 payload `self-improve-agents-dev/meta-agent/` | 平台发行物 | 模板改完后同步/打包，最后 `diff -rq` 验收 |
| live 副本 `<数据目录>/agents/<name>/` | Agent 自身资产 | 只能由该 Agent 走 `self-improve` + 人类批准；本方案只给流程 |
| `common/` 平台机制 | 平台代码 | 只做确定性检查、审批保护这类必要机制 |
| `scripts/`、`memory/`、`.agent/` | 不在自进化范围 | 人类/平台直接改 |
| 下游子 Agent 的领域资产 | 各 Agent 自己 | 只验证继承与同步，不替它们改 |

原则：

- 先减法后加法。
- 一个事实只有一个 owner：知识页写“事实是什么”，技能写“怎么做”。
- 能写成确定性检查的，不写成提醒。
- 改模板必须落到安装态才算完成。

## 4. P0：完整性修复

### 4.1 治理语义统一

**问题**：`gene.md` 与 `self-improve` 都要求“修改自身资产须经人批准”，但两条 workflow 都是 `writeset: panel`，方案评审和改动评审都是 AI 评审团，没有 human gate；平台也没有对 `gene.md` 的额外保护。

**证据**：

- `gene.md:16`：修改自身资产须经人批准。
- `skills/self-improve/SKILL.md:78,392`：Human Approve；没有人类明确批准不得 Apply。
- `workflows/self-evolve/workflow.yaml:12,42,77`：`writeset: panel`，两处 `judge: panel`。
- `workflows/self-maintain/workflow.yaml:13,35,62`：同上。
- `common/` 中没有针对 `gene.md` 的审批保护。

**建议方案 A（推荐）**：

- 平台侧增加围栏：diff 触及 `gene.md`、`skills/self-improve/` 或其他自进化入口时，无论 `writeset` 是什么，都必须有 `subject: human` 的批准；评审团不能签。
- `agent.md` 硬规则 3 补一句：该保护由平台围栏执行，不靠自报。
- `self-improve` 明确：普通资产可走已批准的 panel 流程；`gene.md` 与自进化入口必须 human。

**备选方案 B（不推荐）**：修改 `gene.md` 措辞，承认“在已批准的自进化工作流内，评审团可代行批准”。这会削弱最上层的硬边界，且需要同时写清哪些资产仍只能人批。

**验收**：构造一个只改 `gene.md` 的 run，panel 通过后 commit 必须被拒；带 human 批准后放行。

### 4.2 发行版事实修正

**问题**：多个 ops 技能和平台知识写死开发态端口/路径。安装态 API 端口随机（写在 `<dataRoot>/runtime/listen.json`），`$ROOT` 由平台注入，`common/scripts/server.mjs` 在 Agent 工作区里不存在。

**证据**：以下文件含 `8091`：

- `skills/create-agent/SKILL.md`
- `skills/dispatch-agent/SKILL.md`
- `skills/dispatch-agent/scripts/dispatch.mjs`
- `skills/job-ops/SKILL.md`
- `skills/project-ops/SKILL.md`
- `skills/project-troubleshoot/SKILL.md`
- `skills/runtime-ops/SKILL.md`
- `skills/skill-ops/SKILL.md`
- `skills/workflow-ops/SKILL.md`
- `knowledge/wiki/platform/development-workflow.md`
- `knowledge/wiki/platform/platform-architecture.md`
- `knowledge/wiki/platform/service-deployment.md`
- `knowledge/wiki/platform/troubleshooting.md`

`upgrade.md` 的“还没修的（别以为已修）”已承认同类问题未修完。

**动作**：

1. 新增 `knowledge/wiki/platform/installation-layout.md`，作为“源码 / payload / 安装态 / 数据目录”的唯一事实页：`$ROOT`、`PROTO_AGENT_API_BASE`、`runtime/listen.json`、`agents/`、`sessions/`、`attachments/`、CLI 位置。
2. 所有技能里的端口统一改成解析顺序：`PROTO_AGENT_API_BASE` → `<dataRoot>/runtime/listen.json` → 仅开发态默认 `8091`。`8091` 只允许出现在“开发态默认值”注解里。
3. 所有 `common/scripts/server.*` 改成 `$ROOT` 下的真实入口；Agent 工作区没有 `scripts/` 的地方直接删掉引用。
4. `self-audit` 增加可复跑检查：`8091|common/scripts/server` 命中即报告（允许白名单行）。

**验收**：

- 安装态 `curl <listen.json 端口>/api/health` 返回 200。
- `<安装目录>/resources/dist/common/server/cli/workflow.js --help` 退出码 0。
- grep 只剩白名单。

### 4.3 知识索引完整性

**问题**：`wiki_index.md` 有两条死链；`knowledge/wiki/platform/` 下 7 篇最有价值的平台文档完全没有进索引；`log.md` 有记录但无对应页。

**证据**：

- 死链：`entities/pi-coding-agent-runtime.md`、`topics/pi-integration-analysis.md` 均不存在。
- `wiki_index.md` 只有核心模型、原有概念、实体、主题四区，没有 platform 区。
- `log.md` 的 2026-08-27 两条记录（Pi Runtime 知识入库、TypeScript Workflow 实现）没有对应页面。

**动作**：

- 删除或补建两条死链；若补建，必须与现有 `platform/runtime-*` 合并，不新造重复页。
- `wiki_index.md` 增加 `## 平台` 区，列出 `platform/` 全部页面，每行加一句用途。
- `log.md` 每条记录标注“对应页面 / 已退役”，不允许“有 log 无页”。
- `self-audit` 增加链接检查脚本：遍历所有 `wiki/*.md` 的 Markdown 链接，`test -e` 失败即报告。

**验收**：索引里每个链接可解析；每个 wiki 页都能从索引到达；log 无悬空记录。

### 4.4 悬空技能引用

**问题**：`diagnose` 让 Agent 读 `trace-forensics`，但 `skills/` 下没有这个技能。

**证据**：`skills/diagnose/SKILL.md:36`。

**动作（推荐）**：不新建技能。

- 把 trace 读取写成 `diagnose` 的一节，或落到 `knowledge/wiki/platform/session-traces.md` + `job-ops` 的日志/现场取证段。
- `diagnose` 改成指向真实路径与真实技能。

**验收**：`grep -rn 'trace-forensics' meta-agent` 零命中；按新写法能在真实 trace 文件上走通。

### 4.5 过期/重复预设状态

| 项 | 问题 | 动作 | 落点 |
|---|---|---|---|
| `memory/environment.md` | `cli: claude` 与 `.agent/runtime.yaml` 的 `provider: pi-sdk` 矛盾 | 改成实际 provider，或删掉不可靠字段，只留目录约定 | 人类/平台改，不走 self-improve |
| `knowledge/evaluations.md` | 与 `evaluation/evaluations.md` 双台账 | 合并到 `evaluation/evaluations.md`，删除前者 | 模板 |
| `scripts/` 旧入口 | `runtime.py`、`env.sh` 带 `--dangerously-skip-permissions`，且无任何引用 | 删除或显式标 `deprecated` 并移出可执行路径；`scripts/README.md` 说明现状 | 人类/平台改 |
| `agent.md` 执行入口 | 若仍引用不存在的 `scripts/` 或向上找 `package.json` | 改用 `$ROOT` 注入的 CLI 路径 | 模板 |

**验收**：`grep -rn 'dangerously-skip-permissions' meta-agent` 零命中；`knowledge/` 下无 `evaluations.md`；`memory/environment.md` 与 `.agent/runtime.yaml` 一致。

## 5. P1：技能收口与契约补齐

### 5.1 职责地图与退役/合并

先产出一张**非注入**的 `skills/_spec/RESPONSIBILITY_MAP.md`，列为：

```text
职责 | 唯一负责 Skill | 支撑 Knowledge | 对应 workflow 步骤 | 状态
```

用这张表决定退役，而不是用“有没有被别的文件引用”。技能发现渠道是每轮注入，零引用不等于孤儿。

**建议的退役/合并清单**（需 D2 确认）：

| 技能 | 建议 | 理由 |
|---|---|---|
| `replan` | 退役，内容并入 `diagnose` / `plan` | workflow 的 `plan_review.fail → plan` 已承担重规划；本身零引用 |
| `understand_goal` | 并入 `create-agent` 的 Discover 或 `self-improve` 的 Analyze | 只被 `replan` 引用，实际是一段目标澄清方法 |
| `detect_observation` | 重写并接进 `self-evolve` 的 observation 入口，或并入 `self-improve` | 职责（长期数据挖掘）是真缺口，但正文仍是旧提示词结构，且零引用 |
| `smart-locate` | 并入 `project-troubleshoot` 的“找文件”一节 | 单独成技能价值不足；它防的是排障场景的裸 `find` |
| `verify` | 并入 `evaluate` 的“证据收集”段，或明确 `verify → evaluate` 的固定顺序 | 两者语义高度重叠；workflow 实际用 `platform check` 做验证 |
| `skill-ops` | 保留但收窄为“技能编写标准”，由 `self-improve` 明确委托 | 不建议直接退役：它是 `_spec` 唯一的过程性入口；问题只是与 self-improve 边界不清 |
| `llm-wiki-ops` | 保留，做成知识库运维唯一来源 | `knowledge/README.md` 只留结构和指针 |
| `self-audit` | 保留，扩成定期体检入口 | 它是主动巡检的唯一承担者 |

**验收**：职责地图里每个技能只有一条主职责；没有两个技能同时声称负责同一件事；退役项在所有 workflow / `agent.md` / 技能正文中零引用。

### 5.2 frontmatter 与 I/O 契约补齐

**问题**：15/27 个技能缺 `inputs/outputs/dependencies/next_skills`：

```text
build, create-agent, detect_observation, diagnose, dispatch-agent, evaluate,
experience-log, plan, repair, search, self-improve, self-learn, smart-locate,
understand_goal, verify
```

**动作**：

- 逐项补 frontmatter，优先补核心技能。
- 对参与 workflow 的技能，在正文 `## Output` 里写清对应产物结构与文件名。平台会在步骤提示里点名 `outputs`，但技能自己也应写清 schema。
- `experience-log` 补 `report.yaml` 结构，至少覆盖 `report_complete` 要求：结论、证据、遗留问题/下一步。
- `self-audit` 增加 frontmatter 解析检查。

**验收**：所有 `SKILL.md` 的 frontmatter 可解析；至少 `name/version/description` 齐全；核心技能按 `_spec/QUALITY_CHECKLIST.md` 十维自评 ≥8/10。

### 5.3 单一来源收口

定义四组边界，写进职责地图：

- **自进化流程**：`self-improve` 负责“何时改、怎么批准、怎么验证、怎么提交”；`skill-ops` 只负责“SKILL.md 怎么写”。
- **学习管线**：`experience-log` 记任务事实 → `self-learn` 把经验转成知识候选 → `llm-wiki-ops` 负责入库/索引/冲突/过期；`detect_observation` 只负责从长期数据提假设。
- **验证与判定**：`verify` 取证，`evaluate` 判定；若合并，保留 `evaluate` 作为唯一入口。
- **平台运维**：`project-ops` 管启停/状态/日志；`project-troubleshoot` 管诊断；两者互相引用，不重复命令表。

**验收**：每对技能有明确的“什么时候用 X、什么时候用 Y”；没有两份互相矛盾的命令/规则。

### 5.4 确定性检查落地

把 `evaluation/README.md` 里写在纸上的检查做成真：

| 检查 | 做什么 | 放哪 |
|---|---|---|
| `dead-ref` | 扫 Markdown 链接 + 反引号里的 `Skill \`name\``，解析失败即报 | `skills/self-audit/scripts/` |
| `skill-frontmatter` | 每个 `SKILL.md` 的 frontmatter 可解析，`name`=目录名，含 `version/description` | 同上 |
| `workflow-skill-contract` | workflow 里每个 `skill:` 都存在；该技能声明了对应 outputs；无悬空引用 | 同上 |
| `knowledge-index` | 每个 wiki 页可从索引到达；所有链接可解析 | 同上 |
| `capability-map-consistency` | 先改定义：只检查“`agent.md` 列出的技能都存在”，不要求“`skills/` 下都列出”（否则与自动注入矛盾） | 同上/平台 |

**验收**：对模板跑全绿；对故意构造的坏样本跑全红；结果接进 `self-audit` 报告。

### 5.5 导航一致性

- `agent.md` 保持 60 行左右，不膨胀。
- 增加 3–5 行“知识地图”：平台架构/运行时、自进化、运维、故障模式、学习与评估，指向 `knowledge/wiki/INDEX`。
- 任务表要么覆盖全部技能，要么明确写“下表只是常见路径，完整清单以每轮注入为准”；同时把 `capability-map-consistency` 改成与这句话一致。
- 修掉 `evaluation/README.md` 与 `agent.md` 的矛盾后，检查才有意义。

**验收**：`agent.md` 不超过约 100 行；技能/知识都能从“注入清单 + INDEX”两条路找到；检查不再必红。

### 5.6 领域内容分离

- `search` 里的淘宝/1688/opencli 反爬整节移到 `knowledge/wiki/topics/ecommerce-scraping.md`（或一个领域技能）。
- `search` 只保留通用搜索流程：本地知识优先、来源验证、raw→wiki。
- 新知识页登记进索引。

**验收**：`search/SKILL.md` 无 `淘宝|1688|opencli-humanize|x5sec|AUTH_REQUIRED`；新页面可从索引到达。

## 6. P2：知识层补强

### 6.1 索引 v2

`knowledge/wiki/INDEX`（或重写 `wiki_index.md`）每行：

```text
页面 | 一句话用途 | 状态（validated|draft|deprecated） | last_verified | 来源
```

必须包含 `platform/` 全部页面。索引本身不注入，但 `agent.md` 的知识地图指向它。

### 6.2 缺失事实页（按价值排序）

1. `platform/installation-layout.md`（P0-2 的载体；最高优先）
2. `platform/data-directory.md`（数据根、agents、sessions、attachments、memory、runtime）
3. `agent/memory-model.md`（L1 `MEMORY.md`、L2 index/entries、预算、什么进记忆/什么进知识）
4. `platform/model-connections.md`（连接、模型、缓存、runtime family 差异）
5. `platform/backup-upgrade.md`（export/import、upgrade/merge、基线与回退）
6. `platform/dispatch-a2a.md`（本机 HTTP、会话、外部 A2A 信任边界）
7. `platform/scheduler.md`（schedule.js、listen.json、时区、一次性任务的实现方式）
8. `platform/session-traces.md`（trace 路径、读法、与 job-ops/diagnose 的关系）

原则：每个子系统一页；技能只写“怎么做”，知识页只写“事实是什么”；互相链接，不复制。

### 6.3 新鲜度与元数据策略

- 每页头部统一：`status`、`last_verified`、`source`、`confidence`。
- `llm-wiki-ops` 增加“过期/冲突/退役”处理：平台版本变化、命令失效、页面超过 N 天未复核 → 标 `stale`，使用前必须复核。
- `self-audit` 报告里列出 `stale` 页面。
- 现有 4 篇核心模型页（`agent-model`、`evolution-model`、`governance-model`、`failure-patterns`）补元数据。

### 6.4 开发文档移出元 Agent 知识域

- `platform/development-workflow.md` 是平台源码开发文档，与 `agent.md`“平台源码/打包/部署不是我的活”冲突。
- 建议：删除，或压缩成一张“定位表”（仓库结构、CLI 位置、测试入口），不保留 `npm run build|vitest|新增 Runtime Provider` 这类开发流程。
- `service-deployment.md` 同理：只保留 Agent 运维需要的“服务怎么起、日志在哪”，把部署/打包内容移回平台文档。

### 6.5 生命周期技能：`agent-lifecycle-ops`

补“建、运、退”里缺的“退”：

- 停定时任务、撤销派活/A2A、导出备份、归档工作区、移除注册、保留 git 历史。
- 破坏性步骤必须 human gate。
- 与 `backup-ops`、`schedule-ops`、`dispatch-agent` 互相引用。

### 6.6 安全技能：`security-ops`

补密钥与权限的操作流程：

- 模型连接密钥、平台密码、审批密钥的存放位置与“永不进 git/包”清单。
- 权限 preset、审计日志、外部 A2A 的信任边界。
- 密钥轮换与泄漏处置。
- 与 `gene.md` 的硬边界、`agent.md` 的“不动权限/密钥/Runtime 配置”对齐。

### 6.7 故障止血流程

作为 `project-troubleshoot` 的一节，不新技能：

```text
止损（停调度/停派活/回滚）
  → 保现场（trace/日志/状态）
  → 通知人
  → 根因
  → 复盘
```

明确：止血阶段不追求根因。

## 7. P3：继承与传播

### 7.1 核心技能 vs 元 Agent 专属技能

现在 fork 只能按 `skills` 整组选或只留 `self-improve`，导致子 Agent 继承全部 27 个技能。开发检出里的子 Agent 实际带着 28–31 个 Skill、7–9 个 Workflow，和模板的 2 条 workflow 明显脱节。

**建议分层**：

- **CORE（所有 Agent 必带）**：`self-improve`（平台强制）、`self-audit`、`verify`/`evaluate`；`workflow-ops` 按该 Agent 是否使用 workflow 决定。
- **META（元 Agent/运维 Agent 带）**：`create-agent`、`self-upgrade`、`backup-ops`、`dispatch-agent`、`project-ops`、`project-troubleshoot`、`runtime-ops`、`schedule-ops`、`job-ops`、`skill-ops`、`llm-wiki-ops`、`security-ops`、`agent-lifecycle-ops`。
- **DOMAIN**：各 Agent 自己的领域技能。

### 7.2 落地方式

先不改平台接口：在 `create-agent` 的 Apply 步骤增加“裁剪继承技能”——fork 后、首次提交前，把不属于该 Agent 职责的 META 技能退役/删除，并写进创建计划。若发现需要更细粒度，再扩展平台 fork 的 `assets` 为按技能选择。

### 7.3 传播验收

- 选一个子 Agent 跑 `agents.js audit` → `upgrade --all` → 逐个 `merge` 预览 → 用户点头 → `--apply`。
- 验证它的 `skills/`、`workflows/` 与模板差异只剩“它自己改过的”。
- 源码模板与 `-dev/meta-agent` 的 `diff -rq` 为零；安装态 smoke test 通过。

## 8. 执行顺序与里程碑

| 里程碑 | 内容 | 退出条件 |
|---|---|---|
| M0 决策 | 锁定 D1–D5 | 决策留档，不再反复 |
| M1 P0 | 治理、发行版事实、索引、悬空引用、过期状态 | 模板零死链/零悬空引用；安装态 smoke test 通过 |
| M2 P1 | 职责地图、退役/合并、frontmatter、单一来源、确定性检查、导航 | 职责地图无重叠；检查全绿；workflow 仍能加载 |
| M3 P2 | 索引 v2、事实页、新鲜度、开发文档移出、生命周期/安全/止血 | 知识地图覆盖全部页面；self-audit 报 stale；新技能有 dry-run |
| M4 P3 | 核心/元技能分层、create-agent 裁剪、子 Agent 传播、payload 同步 | 一个子 Agent 审计通过；`diff -rq` 为零 |

每个里程碑都必须在 `-dev` 安装态复验一次，不能只在源码树里自测。

## 9. 与既有整改拆解的差异

仓库根目录 `meta-agent资产整改提升方案_拆解.md` 的以下描述已与当前模板不一致，执行时以本方案为准：

| 既有描述 | 当前事实 |
|---|---|
| 模板有 8 条 workflow（含 `evolve-agent`） | 模板只有 2 条：`self-evolve`、`self-maintain` |
| `replan` 没有 frontmatter | `replan` 已有完整的 `inputs/outputs/dependencies/next_skills` |
| `detect_observation` 缺 frontmatter | 已有 `name/version/category/description`，但正文仍是旧 `INPUT/ROLE/OBJECTIVE` 结构 |
| 评审用“零引用”判 Skill 孤儿 | 技能发现靠每轮注入，零引用不能单独作为退役判据；应按职责是否被另一个 Skill 真正覆盖 |

## 10. 需要先定的决策

| 编号 | 决策 | 建议 |
|---|---|---|
| D1 | `gene.md` / 自进化入口是否必须 human gate？ | 必须；panel 只签普通资产。平台围栏执行，不靠文字。 |
| D2 | 退役/合并清单是否按 §5.1 执行？ | `replan`、`understand_goal` 退役；`detect_observation` 重写；`smart-locate`、`verify` 合并；`skill-ops` 保留但收窄。 |
| D3 | 核心技能集包含哪些？ | `self-improve` 必带；`self-audit`、`verify`/`evaluate` 建议必带；`workflow-ops` 按是否用 workflow 决定。 |
| D4 | 是否新增 `security-ops`、`agent-lifecycle-ops`？ | 建议新增；止血先并入 `project-troubleshoot`。 |
| D5 | `development-workflow.md` / `service-deployment.md` 怎么处理？ | 前者删除或压缩成定位表；后者只留 Agent 运维事实，开发/部署内容移回平台文档。 |

## 11. 风险与回滚

- **退役技能**可能删掉 Agent 真正需要的能力：保留 git 历史；退役后观察一个周期；`self-audit` 报告保留“已退役及替代入口”。
- **改审批语义**可能卡住自动化：先在一个 workflow 试点，确认 human gate 的 blocked/resume 体验，再推广。
- **知识页扩散**：坚持“一子系统一页”，技能只链接；新增页必须进索引并标 owner。
- **只改源码没同步 payload**：把 `diff -rq` 和安装态 smoke test 写进每个里程碑的退出条件。
- **live 副本已漂移**：先 `agents.js audit`，不要直接手改；下游修改只能由各自 Agent 走 `self-improve` + 人类批准。

## 12. 非目标

- 不重做平台架构、不新增 Runtime、不做领域知识库。
- 不重写 `self-improve` / `workflow-ops` 的成熟主体，只做边界和契约修补。
- 不替子 Agent 决定它的领域能力；只保证继承与同步机制可用。

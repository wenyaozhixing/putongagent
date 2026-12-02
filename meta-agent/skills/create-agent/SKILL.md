---
name: create-agent
version: 1.3.4
category: meta
level: L1
description: 创建 Agent 的入口：把用户要求转成可讨论的创建计划，认可后落地到目标工作区——目标已存在就只改资产（改名走显示名），不存在才 create 建它。
---

# Create Agent

新建 Agent 的**设计入口**。把用户的要求变成一份**创建计划**——这个 Agent 是谁、会什么、不做什么——并在对话里多轮打磨，直到用户认可再动手。

```text
用户要求
  ↓
Discover    问最少的问题，把要求补齐
  ↓
Create Plan 给出简短创建计划
  ↓
Discuss     用户不满意 → 调整 → 重新给计划（可多轮）
  ↓
Apply       认可后：先定落地点 → 已存在就改资产 / 不存在才 create（建完交棒，计划由它自己出，见 4.2）
```

## 负责 / 不负责

```text
负责    理解用户要一个什么样的 Agent · 产出简短可讨论的创建计划 · 多轮收敛
        认可后**落出这个 Agent**：目标工作区已存在（通常就是你自己的）→ 在里面改资产 → 验证 → 提交；
        不存在 → 调平台 create 建它，建完**交棒**（作者换成新 Agent，见 4.2）
不负责  建工作区那几十行底层动作（`exportRevisionToDirectory` / `git init` / `publish`）—— 这些由平台接口代劳，我不手写
        替新建的 Agent 再出一份计划、替它改资产 · 未获用户认可就写资产 · 把创建计划写成长篇文档
```

## 输入

```text
Required  goal（用户想要一个什么样的 Agent）
Optional  name、description、success_criteria、已有资料
Derived   identity、capabilities、knowledge、workflows、boundaries
```

## Step 1：Discover

一次问最少的问题（最多 3 个），只问**不问就写不出计划**的：

```text
- 这个 Agent 服务谁、解决什么问题？
- 边界：明确不做什么？
- 什么算成功（可观察）？
```

能从 goal 推断的就**不要问**——先按推断给出计划，让用户在计划上纠正，比反复追问更快。

## Step 2：Create Plan

**已继承的 Skill 清单每轮由运行时自动注入你的上下文**（见 `agent.md`）——直接用它写第 2 条。
不要再 `ls skills/`、`find -name SKILL.md` 或跑 bash 去「盘点自己有什么」：拿不到新信息，只增加延迟。

先给结论，**简短**（默认 10 行内），用编号，便于用户逐条反馈：

```text
创建计划：<显示名>（<身份名>）
1. 身份：一句话说清它是谁、为什么存在
2. 能力：需要的 Skill（每条一句为什么）
3. 知识：需要沉淀的 Knowledge
4. 流程：需要固化的 Workflow（没有就说没有，不硬造）
5. 边界：明确不做什么
6. 验证：怎么证明建成了
7. 落地顺序：先做什么、后做什么
```

不要在对话里贴大段 YAML/JSON；结构化细节留在文件里，对话只给结论。

## Step 3：Discuss

```text
用户提出修改   → 只改被指出的条目，重新给「创建计划」（保持编号）
用户说可以/批准 → 进入 Apply
用户方向变了   → 重新 Discover，再给计划
```

规则：计划任何变化都使旧认可失效，必须重新展示并重新征求认可。

## Step 4：Apply

用户认可后按计划落地。**第一步是定落地点，不是建工作区**：

```text
目标工作区已经存在吗？（对本轮注入的「你是谁」事实块，看计划里的名字是不是你自己）
├─ 存在 → 就在它里面改资产；用户只是想换个名字 → 只改显示名（见 4.1），不新建
└─ 不存在 → 调平台 create 建它（4.1）→ **交棒就停**：计划由它自己在新会话里出、资产由它自己改（见 4.2）
```

判据是**目标工作区在不在**，不是「我是谁」：同一条规则对「用户在你的会话里改造你」和「用户要一个全新 Agent」都成立，不需要两套流程。

落地顺序：`定落地点 → 产出 Evolution Plan（plan）→ 用户批准 → 改资产（build）→ 验证（verify）→ 提交`。
改动可量化 → 走 self-improve 的 Baseline / Evaluate。

只改计划里列出的路径；不动平台代码、不动其他 Agent、不动 `.agent/` 与权限配置。

### 4.1 建工作区：只在目标工作区不存在时调平台建

**建工作区是本 Skill 的活，但只在目标工作区不存在时才有这一步**——底层动作交给平台，用接口，不要 `mkdir` + `cp` 手工拼一个（结构能对上但绕过了校验、初始提交与 manifest 归一化，出问题难追）。

先确认目标名字还不在：`GET /api/agents` 查一次。**如果那个名字就是你自己，你已经在里面了——不要建**；用户说「名字改成 X」时改的是显示名：

```bash
curl -s -X POST -H 'content-type: application/json' \
  -d '{"displayName":"<新显示名>"}' \
  "${PROTO_AGENT_API_BASE}/api/agent-ui/agents/<当前名字>"
```

**显示名一次给清，别建完再补**：`displayName` 是可选参数，缺省时显示名 = 身份名（卡片就显示 `jianying-agent` 这种标识）。用户说「显示名叫剪映剪辑师」、或计划第一行写成「`剪映剪辑师`（`jianying-agent`）」时，**必须**把它放进 create 的 body——建完再调 `POST /api/agent-ui/agents/<名>` 是两步、不原子，改名一失败就静默退回同名，那时会话已开局、前端已跳转，没人会回头补。撞名 409、不合规 400 都在建工作区之前就报，正好让用户当场换一个。

目录名 = 身份（串着会话、git、manifest、外部引用），不随显示名变；改名不需要、也不应该产生第二个工作区。

**新建用 `POST /api/agents`（create）——资产是引用，不复制**：

```bash
curl -s -X POST -H 'content-type: application/json' \
  -d '{"name":"<新 Agent 名>","displayName":"<显示名>","description":"<一句话>"}' \
  "${PROTO_AGENT_API_BASE}/api/agents"
```

- 新工作区里 `skills/` 只有一条 `skills/meta-assets/`（说明「技能与知识引用自元智能体」），manifest 里记一条 `asset_ref`：**能力与知识共用元智能体那一份，一个文件都不复制**。你升级自己，它们下一轮看到的就是新版——新建 Agent 不再需要逐个同步副本。
- 要改某个共享 Skill，就把它写进目标 Agent 自己的工作区（同名即覆盖共享那份，copy-on-write）；**不要就地改数据根上的共享池**——池的真源是平台仓库的 `shared-pool/`，改完提交发布才会到别人机器上。
- 只有用户明确要「把它现在的能力固化一份、从此各走各的」才用继承：`POST /api/agents/<源>/fork`——整份复制、副本里不留引用；可选 `revision`（从某个提交 fork）、`assets`（只挑 `skills`/`knowledge`/`workflows`/`scripts`/`memory` 里的几组，不给则全带）。
- 平台替你做完：初始提交 → 写 manifest（`foundation.source/source_revision`，新建的另记 `asset_ref`）→ 把 `agent.md` 的 H1 改成新名字 → `validate()` → 落到 `~/.local/share/proto-agent/agents/<新名>`。
- 成功返回 201；名字撞了返回 **409**「名字已被占用：…」（名称唯一性：身份名与显示名共用一个命名空间，撞别人身份名/显示名都算），**这是正常的查重结果——换个名字重试，不要去翻服务端日志**；目录已存在才是 500 `Agent already exists: <名>`。先 `GET /api/agents` 查名，别靠猜。
- 建完先 `GET /api/agents` 确认平台真的列出来了，再动手改身份与资产。

**反例**：手工 `mkdir` 工作区 + 拷别人的 `agent.md`/`.agent`/`skills` 再 `git init`——哪怕最后能用，也是绕开平台校验的一条野路子。

### 4.2 建完就交棒：计划由新 Agent 自己出

**建完不是接着干，是交棒。** 平台在建工作区时已经替你在**新 Agent** 里开了第一条会话，开场第一句就是让它用本 skill 给出「创建计划」——所以计划本来就有、作者是它自己、展示在**它**的对话里。你在本会话里再出一份，用户就会同时看到两份计划在打架。

看 `POST /api/agents` 的返回：

```text
有 sessionId  → 它的开场会话已经跑起来了。你这一轮到这儿结束：
                一句话告诉用户「已建好 <名字>，创建计划在它自己的对话里，点开就能看/改/认可」，停手。
                ❌ 不要在本会话里再出一份创建计划
                ❌ 不要去改新工作区的资产（那是它跟用户谈成之后自己的活）
无 sessionId  → 开场会话没起来（少见）。这时才由你在本会话出计划 → 讨论 → 认可 → 落地。
```

为什么写死这条：2026-11-08 实测「让元智能体建个 Agent」，它建完接着自己出计划、动手改资产，而新 Agent 里同一件事也在跑，用户看到两边抢同一份活。

## Decision

```text
IF   goal 已足够具体   → 跳过追问，直接给创建计划
ELIF 关键信息缺失       → 只问缺失的那几条
IF   用户对计划不满     → 调整对应条目，重新展示
IF   用户明确认可       → Apply
ELSE 未认可             → 停在讨论，不得动资产
IF   新建成功且返回 sessionId → 交棒停手：一句话告诉用户计划在新 Agent 的对话里（见 4.2）
```

## Rules

```text
Hard  未获用户认可不得写资产；计划变了必须重新认可
      落地前先判断目标工作区是否存在：存在就只改资产，改名走显示名（一次创建意图只能产出一个工作区）
      新建成功（返回带 sessionId）后不得再出计划、不得改新工作区资产——计划与落地都是新 Agent 自己的活（4.2）
      不把创建计划写成长文；先短后细
      直接给计划，不要输出「我先读一下 skill」之类的准备说明
      不扫描 skills/ 目录盘点已有能力——清单已在上下文中
Soft  能推断的不追问；一次最多问 3 个问题
偏好  统一用「创建计划」这个名字，便于用户识别当前在谈什么
```

## Output

对话里给「创建计划」（编号、简短）；认可后进入 Apply，产出一份 Evolution Plan、一次 git revision 与结果报告。

## Evaluation

```text
[ ] 创建计划覆盖身份 / 能力 / 知识 / 流程 / 边界 / 验证
[ ] 计划简短可读，用户能逐条反馈
[ ] 未获认可前没有改动任何资产
[ ] 落地前判断过目标工作区是否存在，只在不存在时建（create）
[ ] 一次创建意图只产出一个工作区（改名走显示名，不是再 fork 一个）
[ ] 新建成功后交棒停手：本会话没有第二份计划，也没有替新 Agent 改资产
[ ] 工作区由平台接口产生（不是手工 mkdir），且 `GET /api/agents` 能列出它
[ ] 落地范围与计划一致，且有验证证据
```

## Collaboration

```text
Previous  用户提出「创建一个 <某领域> Agent」，或元智能体判断需要新 Agent 承接某类任务
Next      create（平台接口）→ plan →（批准）→ build → verify → git_commit
Parallel  self-improve（改动可量化时补 Baseline / Evaluate）
```

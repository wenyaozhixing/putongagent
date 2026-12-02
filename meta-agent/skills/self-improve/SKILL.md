---
name: self-improve
version: 3.4.0
category: meta
description: 从任务中的失败、纠正、重复或新目标出发，分析能力缺口，形成 Evolution Plan，经人类批准后修改 agent.md / gene.local.md / skills / knowledge / workflows（平台核心 gene.md 在共享池，不在 Agent 工作区），并完成验证与 Git 提交。
---

# Self-Improve

用于 Agent 自进化：发现问题 → 分析 → 计划 → 人类批准 → 修改五类资产 → 验证 → Git 提交 → 回到原任务。

```text
Analyze → Plan → Human Approve
        → [Baseline] → Apply → Verify → [Evaluate]
        → Git Commit → Report

[ ] 内的两步只在改动可量化时执行，见 Step 4 / Step 7。
```

本 Skill 负责“如何自进化”，不替 Agent 判断所有进化方向。

## 负责 / 不负责

```text
负责    判断是否值得沉淀 · 分析缺口属于哪类资产 · 输出可直接审批的 Plan
        批准后只改五类资产 · 可量化时冻结 Benchmark 并同尺比较 · 三层验证 · 一条 commit + 报告
不负责  改 .agent/ / 权限 / 密钥 / Runtime 配置 / 平台代码 · 改其他 Agent 的 Workspace
        未获批准就改长期资产 · 给不可量化的改动硬造 Benchmark · 把一次性问题包装成长期能力
```

## 输入

```text
Required  goal（要解决什么）、evidence（触发它的失败 / 纠正 / 重复现象）
Optional  candidate_paths（可能相关的资产路径）、success_criteria（用户期望的可观察结果）
Derived   trigger_type、asset_scope —— 由 Step 1 得出
```

## 何时进 self-evolve Workflow

普通进化优先用本 Skill 自主完成分析、计划、修改和验证。需要更严格的步骤、Gate、Benchmark 或可审计执行时，进 `self-evolve` Workflow——它只执行**已经确定**的进化方案，不替 Agent 决定该不该进化。

**选哪条只看一句话：这一轮写不写得出「改前 / 改后同尺对比」。** 写得出来 → `self-evolve`；写不出来 → `self-maintain`。

- `self-evolve`（目录 `workflows/self-evolve/`）——五种触发：运行错误 / 成功经验 / 长期观察 / 用户新要求 / **学做法**。它们只在入口那一步取证方式不同，之后的主干完全一样。旧的四条 `evolve-from-*` 加 `evolve-agent` 已合并进来，**别再按来源选流程**。
- `self-maintain`（目录 `workflows/self-maintain/`）——建新资产 / 补资料事实 / 修确定性缺陷；旧的 `create-agent` / `learn-agent` / `repair-agent` 已合并进来。

**learn 横跨两条，按产出分**：学「做法」（学完能在某类任务上做对，改前做错或做不到，拿得出对比）→ `self-evolve`；只「补资料事实」（改前改后就是 0→1 的存在性检查）→ `self-maintain`。拿不准就看能不能写出对比，写得出就进 evolve。

## 入口模式（作为 `self-evolve` 第一步被调用时）

平台调本 Skill 跑 `self-evolve` 的第一步时，**只做 Step 1 的分诊**，把结果落盘成 `intake.yaml`，然后停——后面的基线、方案、修改、验证、提交由流程自己的步骤执行，不在这一步抢着干。

```yaml
# intake.yaml —— 四栏，缺一栏这一步就不过（判据 criteria/intake_complete.yaml）
trigger: error | experience | observation | requirement | learn
evidence:      # 每条都带出处：文件:行号 / 命令输出 / commit / trace / 运行数据时间窗
hypothesis:    # 恰好一条，可被证伪：「改掉 X，则 Y 从 A 变成 B」
acceptance:    # 怎样算成功，必须与 hypothesis 里那个 B 对得上
baseline:      # 拿什么当基线：error=改前必然复现；experience/observation=当前指标；requirement=现有行为；learn=改前同类任务做错或做不到的记录
```

五种触发的取证方式不同、产出相同：

```text
error         复现失败 → 定位到具体文件与行        baseline = 改前必然失败
observation   查运行数据 → 给出统计与时间窗        baseline = 指标当前值
experience    抽重复模式 → 举出 N 个成功实例       baseline = 同类任务当前成功率
requirement   分析影响面与兼容边界 → 列出受影响的现有契约  baseline = 现有相关行为
learn         查清改前在哪类任务上做错或做不到 → 学做法/补方法   baseline = 改前同类任务的实际结果
```

## 总流程

```text
1. Analyze        问题是什么？属于哪类资产？值不值得
2. Plan           精确路径 + 改动 + 验证方式 + 可量化与否
3. Human Approve  未批准不得动资产
4. [Baseline]     冻结 Benchmark，记改动前分数
5. Apply          只改 Plan 里列出的路径
6. Verify         结构 + 一致性 + 行为复测
7. [Evaluate]     同一 Benchmark 复测 candidate 并比较
8. Commit         只 stage Plan 路径，报告后回到原任务
```

`[ ]` 内两步仅当改动可量化时执行。可量化与否由 Agent 在 Plan 里声明、人工批准时确认；判不准就算不可量化。

## Step 1：Analyze

不改任何资产，回答四个问题：

```text
1. 是不是长期能力问题？  反复出现？可能再发生？是能力问题而非环境偶发？
2. 缺口在哪类资产？      缺方法 → skills；缺事实 → knowledge；
                         流程不稳 → workflows；行为不一致 → agent.md；
                         本领域反复踩的坑 → gene.local.md（见下节，门槛最高）
3. 最小改动是什么？      能改一个文件就不改三个，能补一节就不重写整个 Skill
4. 不做的后果？          继续临时绕过、重复失败、用户反复纠正
```

Output：`root_cause`（一句话根因）、`asset_scope`、`worthiness`（值得 / 不值得 / 不确定）；作为 `self-evolve` 入口跑时另交 `intake.yaml`（见上节「入口模式」）

Decision：

```text
一次性、环境偶发、没有复用价值 → 不改资产；必要时写 experience/improvement-backlog.md；回到原任务
值得但证据不足               → 先补最小验证或问用户；不直接改资产
值得且证据充分               → 进入 Plan
```

## Step 2：Plan

Output 必须使用以下编号结构，让人类不需要追问就能批准或拒绝：

```markdown
## 进化计划

1. 🎯 **问题**：<一句话>（触发：failure / repetition / correction / new-goal / inefficiency / environment-change）
2. 🏁 **目标**：<一句话>
3. 📝 **改动**：`<path>` — <一句话>
4. 📝 **改动**：`<path>` — <一句话>
5. ✅ **验证**：结构 + 一致性 + <行为复测方式>
6. 📊 **衡量**：可量化 → 冻结 `evaluation/<name>`，对比改动前后；不可量化 → <一句话说明为什么>
7. ⚠️ **风险**：<一句话；没有写“无”>

觉得可以就回「批准」，我照这个改；想调整就说「改 3」。
```

输出约束：

```text
最多 15 行
一行一项，不写长段落
改动项必须带精确路径
emoji 用上面这套，不要自创、不要省略
第 1 项的触发前缀必填
第 6 项必须给结论，不能留空；不确定就写不可量化
把“是否值得”压缩进问题/目标，不单独展开
不展开内部推理与完整证据
没有风险写“无”，不要留空
```

Plan 规则：

```text
一个 Plan 只解决一个主要问题
优先最小改动
不隐藏额外改动
不修改未列入 Plan 的路径
不确定时先问，不先改
高风险改动（agent.md、删除资产、权限相关）必须明确标注
```

## Step 3：Human Approve

完整展示 Plan，等用户明确表示“批准 / 可以 / 执行”。批准的对象是**这一份具体的 Plan**，不是“可以继续”这个动作。

以下都不算批准：

```text
用户没有回应 · 只说“你看着办” · Agent 自己判断“应该没问题”
之前任务里对类似改动的泛泛同意 · 对旧版本 Plan 的批准
```

批准不变量：

```text
Plan 的任何变化（路径、范围、目标、验证方式）都使原批准立即失效，
必须重新展示、重新请求批准；不得用旧批准覆盖新 Plan，也不得“边改边走”。
```

Decision：

```text
批准         → Apply
拒绝         → 不改资产；可写 backlog 标“已拒绝”；回到原任务
要求修改计划 → 更新 Plan，重新请求批准
```

## Step 4：Baseline（仅可量化）

必须在**改动之前**做，否则没有对照。

```text
1. 选 / 建 Benchmark
   已有 → 直接用，确认 frozen: true
   新建 → 先验证它真能区分好坏，再冻结（frozen: true）

2. 记录改动前的能力分
   写入 evaluation/<name>/result-baseline.yaml
   revision 用 git rev-parse --short HEAD
```

Benchmark 文件格式与可用检查见 `evaluation/README.md`。

规则：

```text
冻结后的 Benchmark 本次进化内不得再改；改了就作废重来
Benchmark 与 Evaluator 对 baseline / candidate 必须完全一致
语义评审器有噪声：记录重复打分波动，改进幅度必须显著大于噪声才作数
```

不可量化时跳过本步——Plan 的第 6 项已经写明理由。

## gene 治理（平台核心 / 本地层）

基因分两层，**归属不同**——这一条是 2026-11-03 变的：

```text
gene.md        平台核心（全平台唯一一份，在共享池根：<数据根>/shared-pool/gene.md，≤700 字符）
               只收「任何动作都成立」的公理；不随任何 Agent 走，也不该出现在任何 Agent 工作区里
               改它 = 改全平台公理：要人批准；改完下一轮所有 Agent 一起读到新版

gene.local.md  本地层（本 Agent 自写，可选，≤300 字符）
               只收「本领域任何动作都成立」的原则；不预置，没有就不占任何预算
```

平台每轮按「核心 → 本地层」顺序注入，并在本地层标题里写明「冲突以核心为准」，所以本地层**不能**：

```text
复述核心的句子                     → 换个说法也是重复，占预算不增能力
声明核心不适用 / 重定义             → 领域习惯不能削弱硬边界（比核心更严可以，更松不行）
新增一条跨领域公理                  → 那是平台核心，要人批准 + 全平台同一版
写数字、阈值、工具名、命令、参数      → 那是 agent.md 的「领域硬规则」或 skill 的参数表
写成一次性任务的做法或某次事故的过程  → 那是 experience/ 或 skill 的内容
```

准入（三条同时成立才写；写完先按第二条把数字删一遍再复述一次）：

```text
1 可复用  本领域反复出现（≥2 次）且以后再遇到还会成立，不是一次性事故的补丁
2 是原则  删掉数字、工具名、参数后句子仍成立；写成「必须/不得」的判断句；不写怎么做
3 不重复  平台核心与已有本地层里没有能直接套用的条款
```

一句话判定该写哪里：**删掉数字后句子仍成立 → 原则，进本地层；删了就不成立 → 参数，进 `agent.md` 或 skill**。
`gene.md` 与 `gene.local.md` 里都不出现「≤N 秒 / N 次 / 阈值」这类内容：基因规定判断，参数由领域资产携带。

预算：本地层 ≤300 字符（平台按**注入体**计，注释与标记不算）；超了前缀里会回一句「超出 N/300」，不静默截断。
`npm test` 里的 `common/tests/gene.test.ts` 守住三件事：平台核心 ≤700、池里那份优先于工作区遗留副本、升级永不碰本地层。

**核心基因不在本 Agent 的可改范围**：它不在 `ASSET_PATHS` 里（`git_commit` 会整单拒收），工作区里也不该有。
要改核心就走平台那一侧：人批准后改共享池里那份（本机 `<数据根>/shared-pool/gene.md`，下一轮全平台生效），
并同步平台仓库的 `shared-pool/gene.md`（不同步的话，下次 `pool upgrade` 会把它当「本地改过」报冲突等 merge）。
同样的准则在 ≥2 个 Agent 的本地层都出现，才考虑提升进平台核心（要挤预算，先合并压缩）。

本地层**不进** `self-upgrade` 的升级范围（不在 `UPGRADE_ROOTS`），永远是本 Agent 的后天资产。

## Step 5：Apply

允许改：`agent.md`、`gene.local.md`、`skills/**`、`knowledge/**`、`workflows/**`（平台核心 `gene.md` 不在这里：它在共享池，改它走人批准 + 平台那一侧）
禁止改：`.agent/**`、平台仓库、其他 Agent、密钥与凭证、Workspace 外路径

前置条件（不满足不得开始）：

```text
1. git rev-parse HEAD                             # 记下 base revision
2. git status --porcelain -- <Plan 的每个路径>     # 必须为空
   非空 → 停止，告诉用户先 commit 或 stash，再重新批准执行
```

为什么必须干净：只有 Plan 路径动手前没有 diff，之后的 diff 才 100% 来自本次 Evolution，回滚才不会覆盖用户已有的修改。

规则：

```text
只改 Plan 列出的路径；出现实质偏差就停下重新请求批准
Plan 变化即批准失效

动手后立刻记 changed_paths：
  git status --porcelain 与干净基线比较，得到本次新增 / 修改 / 删除的路径集合
  → 这是唯一允许 stage 和回滚的范围
  → 出现 Plan 之外的路径，立即停止并按 changed_paths 回滚

先 Verify，不立即 Commit
```

## Step 6：Verify

必须覆盖三层；详细方法可复用 `verify` Skill。

```text
结构    frontmatter / workflow.yaml 可解析，路径合法，Skill 名称与目录一致
一致性  agent.md 是否同步新增 / 删除的 Skill 与 Workflow，引用是否存在，
        有无同名冲突，是否误改 Plan 之外的文件
行为    优先用触发这次进化的原始场景复测（原任务重跑 / workflow 冒烟 / 新 Skill 最小示例）
```

结构 / 一致性当场做；**行为复测必须等到下一轮**——Runtime Session 的重建发生在每轮开始时：

```text
agent.md / skills / gene 变更 → 下一轮开始时平台重建 Runtime Session，读到新资产
                            （gene.local.md 新增或改动后，本会话下一轮即带上新的本地层；
                              共享池里的平台核心改了指纹也跟着变，同样下一轮生效）
knowledge / workflows 变更   → 模型当场读文件，本来就已生效

还能继续对话 → 下一轮复测再报行为结果
本轮就是最后一轮 → 如实写“结构 / 一致性已过，行为待下一轮确认”
```

禁止在旧资产上复测来凑一条行为验证——那验证的是改动前的能力。

Decision：

```text
通过 → 可量化走 Evaluate（Step 7），否则直接 Commit（Step 8）
失败 → 只回滚本次 changed_paths：已跟踪文件 git restore -- <changed_paths>，
       新增的 untracked 文件直接删除；禁止 git restore . / git checkout . / git reset --hard
       → 报告失败原因，不产生 Evolution commit
```

## Step 7：Evaluate（仅可量化）

用**同一个** Benchmark 复测 candidate，写入 `evaluation/<name>/result-candidate.yaml`，然后比较。

```text
candidate 均分 > baseline 均分，且 Δ ≥ promotion.minDelta
无单任务回归超过 promotion.maxAllowedTaskRegression
无确定性检查失败（requireNoDeterministicFailure）
```

Decision：

```text
三项都满足 → verdict: improved → Commit
任一不满足 → verdict: regressed / inconclusive
             → 不 Commit，回到 Plan 重新设计，或按 changed_paths 回滚
```

关键回归一律阻止“成功”结论，不允许用总均分掩盖单项失败。判断细节复用 `evaluate` Skill。

## Step 8：Git Commit + Report

提交前：`git status --porcelain`，把变更路径逐个对回 Plan。不在 Plan 内的一律停下、先回滚这些路径，再重新请求批准。

提交：**只 stage Plan 里逐个列出的精确路径**，不要用目录级白名单。

```text
git add -- <Plan 第 3~n 项里的路径>        # 一行一个，例如 git add -- agent.md

禁止  git add -A / git add . / git add -- agent.md skills knowledge workflows
      ↑ 目录级白名单会把用户在这些目录下的其他未提交改动一起 stage

核对  git diff --cached --name-only 必须与 Plan 路径集合完全一致（新增、删除都算）
      多出任何路径 → git restore --staged -- <多出的路径>，回到 Plan 重新确认
```

Commit message：

```text
self-evolve: <一句话目标>

trigger: failure / repetition / correction / new-goal / ...
problem: ...
changes: <Plan 路径清单>
verify: ...
```

Commit 后用下面的编号结构报告，控制在 20 行内：

```markdown
## 进化完成

📦 **Commit**  `<short-hash>`（<n> 个文件，+<add>/-<del>）

📝 **改动**
1. `<path>` — <一句话改了什么>
2. `<path>` — <一句话改了什么>

✅ **验证**
1. 结构 PASS — <一行证据>
2. 一致性 PASS — <一行证据>
3. 行为 PASS / INCONCLUSIVE — <一行说明>
4. 衡量 — `evaluation/<name>` baseline <score> → candidate <score>（仅可量化时；否则整行省略）

👉 **下一步**（回复编号继续）
1. <动作>
2. <动作>

🔄 **生效**  本会话下一轮。
```

报告约束：

```text
最多 20 行
文件改动一行一个，用编号
emoji 用上面这套，不要自创、不要省略
验证最多 4 条，一行一条
下一步必须编号，允许用户只回复数字
不输出完整验证日志、重复需求、非必要边界说明
细节放 Git commit、文件或 artifacts，不堆在聊天回复里
```

## Hard Rules

1. 没有人类明确批准，不得 Apply。
2. 批准只对当前版本的 Plan 有效；Plan 一经修改，原批准立即失效，必须重新批准。
3. 只修改 `agent.md`、`skills/`、`knowledge/`、`workflows/`。
4. Apply 前必须确认 Plan 路径干净；路径上已有未提交改动时，先让用户 commit 或 stash。
5. 只用逐个路径 stage：`git add -- <path>`。禁止 `git add -A` / `git add .` / 目录级白名单。
6. 回滚只回滚本次 changed_paths，禁止 `git restore .` / `git checkout .` / `git reset --hard`。
7. 没有验证通过，不得 Commit。
8. 可量化的改动必须用 Benchmark / Baseline 证明：先冻结 Benchmark、记录 Baseline，改动后用同一 Benchmark 复测。不得在同一轮修改已冻结的 Benchmark 来抬高自己的分数。
9. 改动不可量化时跳过 Benchmark，但必须在 Plan 第 6 项写明理由；不确定算不可量化。
10. 关键回归一律阻止“成功”结论，不得用总均分掩盖单项失败。
11. 不得删除或削弱自身的自进化入口：`agent.md` 的 Self-Evolution 段与 `skills/self-improve/`。
12. 不把一次性问题包装成长期能力。
13. 不修改 `.agent/`、权限、密钥、平台代码或其他 Agent。
14. Evolution 完成后必须回到原始用户任务。
15. 提交后发现回归：`git revert`，并记录原因。

## Output

内部状态，不直接展示给用户；给用户看的是上面的「进化计划 / 进化完成」模板。

```yaml
status:       applied | rejected | not_worthy | failed
trigger_type: failure | repetition | correction | new-goal | inefficiency | environment-change
root_cause:   <一句话>
measurable:   true | false
changes:      [<path>, ...]                      # Plan 批准的路径
verify:       {structure, consistency, behavior} # 各 pass | fail | not_possible
benchmark:    <name>@<version> | null            # measurable: false 时为 null
scores:       {baseline, candidate, delta}       # 同上
verdict:      improved | regressed | inconclusive | not_measured
commit:       <hash or null>
next:         回到原任务 | 等待批准 | 已回滚
```

## 完成标准

```text
识别值得进化的机会，不把一次性问题包装成长期能力
修改前有 Plan 与明确批准；Plan 变化后重新获得批准
Apply 前 Plan 路径干净；只改五类资产
只 stage / 回滚 Plan 路径，不误伤其他未提交改动
可量化：Benchmark 已冻结、baseline 与 candidate 同尺、达标才 Commit
不可量化：Plan 里写明了理由
验证覆盖结构 / 一致性 / 行为；失败能回滚
没有删除自身的自进化入口，完成后回到原任务
```

## 协作

Previous：任意普通任务结束自检、用户纠正、失败复盘、触发意识。

Next：`verify`（验证）、`evaluate`（可量化时比较 Benchmark）、Git 提交、回到原任务。

Parallel：`diagnose`、`plan`、`build`、`repair` 可作为子能力使用，但本 Skill 负责最终路径范围、审批与提交约束。

版本记录见同目录 `CHANGELOG.md`。

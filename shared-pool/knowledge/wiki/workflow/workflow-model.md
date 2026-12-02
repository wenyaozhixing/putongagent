# Workflow Model

Workflow 是可执行流程，回答“先做什么、后做什么、失败怎么办”。

```text
Unit（一个节点）
 ├ 动作（2 种）   run: 命令 | skill: 会话（必须交 outputs）
 └ 判定（4 种）   exit（退出码）| ai（判据库）| panel（评审团）| human（人批）
        ↓
   branch { pass, fail } → 节点 | done
```

YAML 是可审计的定义，Engine 是唯一推进者，**判定由平台出**——Agent 不得自报通过。

> 置信度：高 | 来源：`common/engine/workflow/spec3.ts`、`checks.ts`、`criteria.ts`、`common/server/workflow/{runner,perimeter,rollback,review,approvals}.ts` | 最后更新：2026-10-31（0.1.110）

## 写法（spec 3，0.1.108 起可用）

```yaml
spec: 3
name: <id>
description: …
inputs: [goal]          # 声明性输入清单
writeset: human         # human（缺省，只有人批能定提交范围）| panel（评审通过即签写集）
units:
  - id: <id>
    run: <命令> | skill: <skill名> | workflow: <子流程> | parallel: [ … ]
    outputs: [a.yaml]   # skill 节点必填；相对本次 run 的产出目录
    judge: exit | ai | panel | human
    criteria: <判据名>   # 仅 judge: ai
    evidence: [ … ]      # 判定必读材料
    panel: { reviewers, min_approvals, cross_agent, max_diff_chars, max_backtracks }
    branch: { pass: <节点|done>, fail: <节点> }
    retry: 1 | { n, backoff }
    timeout: 600         # 秒，只管命令行动作（子流程节点写它会被拒）
    terminal: true
```

**写错就报错，不再静默降级**：旧方言的键（`action`/`gate`/`failure`/`next`/`type`/`target`/`check`/`on_fail`/`set`/`capture`/`reviewers`/`version`）、未知键、`skill` 缺 `outputs`、`skill` + `judge: exit`、`judge: ai` 缺 `criteria`、不存在的 `platform check` 名、`parallel` 里放 `skill` 或 `commit`/`rollback`——全部**加载期**失败。

旧写法（没有 `spec`）仍被支持，但只读兼容；改旧流程时顺手迁到 spec 3，映射表见 `skills/workflow-ops/SKILL.md` 第 8 节。

## 判定来源：只有平台能出证据

```text
run: platform check <name>   平台自带检查，退出码归平台所有
  repo_clean / repo_changed / agent_assets_changed / asset_valid
  revision_created / tests_pass / step_artifact
judge: ai + criteria         判据库条目（内置 7 条 + <agent>/criteria/<name>.yaml）
judge: panel                 多 Agent 评审团，可 cross_agent，凑不齐即 FAIL 而不是自评
judge: human                 唯一会 blocked 的判定
```

旧方言那套「`check` 名字拼错就悄悄变成模型自己判」已经消失：现在名字不认识就是加载失败。判据库把验收条件收成一处，改判据不用改几十份 yaml。

## 平台强制，不写在 YAML 里

```text
每步围栏（perimeter）  动作之后、判定之前，用仓库真实状态比一次：
                       定义被改过（workflow.yaml sha 变）→ 这轮作废
                       历史被改写（HEAD 不是上一步后代）→ 这步 FAIL
                       提交超出写集                      → 这步 FAIL
                       提交不是本轮产生的                → 这步 FAIL（「无法归因」，不是越界）
判定归平台             退出码 / 判据结论 / 评审结论由平台采集写盘，Agent 只读
失败即回退（rollback） 以 failed|aborted 结束的 run 自动撤掉本轮改动：
                       已跟踪文件从 HEAD 恢复（先存 diff）、新文件搬进隔离目录不删、历史不动、别人的半成品不碰
                       blocked 不回退（那些改动正是要给人看的）
批准有主体             writeset: human → 只有人签的批准产出写集
                       writeset: panel → 评审通过时签下它看过的那份 diff
```

所以「能不能提交、提交哪些文件」不是流程作者声明的，是引擎按仓库真实状态断言的。

## 失败语义

```text
判定 FAIL  → 先消耗 retry（只管瞬时失败）→ 再走 branch.fail（回溯，有上限）
            → 两样都没有就停：这轮 failed，平台兜底回退
判定值不在 branch 键里 → 这步失败（不会当成通过）
human 无决定           → blocked
回退过的 run           → aborted（已回退、未提交），不会报 passed
max steps 500          → failed
```

## 并发与子流程

- **一个仓库同时只跑一个 run**（0.1.111 起）：锁文件在 git 目录（`<git-dir>/proto-agent-workflow.lock`），不在工作树里，不进提交、不被打回；抢不到锁立刻失败并报出持有者（workflow / 会话 / pid / 开始时间），不排队。持有者进程已死（本机 pid 探活）或跨机且超 6 小时 → 当僵死锁回收。
- **提交归属**：围栏只把本轮 `platform commit` 产生的 revision 算作自己的；区间里出现别的提交就判「无法归因」（另一个进程在同一个仓库动手），而不是判「越界」——两者责任方不同，修法也不同。
- `parallel:` 一次跑多步，全成功才继续；**判定仍在外层，只做一次**。
- 并发里不许 `skill`（一轮 run 只有一条会话，会抢同一会话）、不许 commit/rollback（同时改基线说不清）、两步不许声明同一个 `outputs`。
- `workflow:` 跑同 Agent 的子流程，递归 >5 层按循环引用报错；子流程节点不支持 `timeout`。

## 产物契约

- `outputs` 相对本次 run 的产出目录；**跑之前先清同名文件**（上一步残留不算这次交的）。
- 判「交没交」只有一条规则：从头到尾扫到第一个非零字节、非空白字节。不抽样、不看大小；二进制（图片、安装包）非空即算交付。
- 命令输出超过 4MB 时头尾都保留；失败原因取头 + 尾，不只截一边。

## 设计背景

v3.1 定稿：一个节点只做一件事、只判一次；判定只给结论，路由写在流程文件里，硬约束归引擎。它要解决的是旧机制最贵的问题——**写错了不响**（拼错的 check 名静默降级成模型自判、AI 步骤没有成功信号只能听自报、批准可以由 Agent 自己写）。设计稿在 `sessions/attachments/<session>/工作流架构v3.1-定稿.md`，只在改引擎时读。

---
name: workflow-ops
version: 3.1.1
category: meta
level: L1
description: 使用与编写 Workflow（workflow.yaml）的唯一权威技能：何时该用、怎么选、怎么跑、怎么看结果、blocked 怎么交人批、failed 怎么救，以及 spec 3 写法（2 种动作 × 4 种判定）与验收。
inputs:
  - 要完成的任务（是否重复、有分支、有验收）
  - 目标 Agent 工作区名
outputs:
  - 一次可观察的 run（status + 产物记录）
  - 或一份能加载通过的 workflows/<id>/workflow.yaml
dependencies:
  - 平台服务运行中（地址取 `PROTO_AGENT_API_BASE`，缺省读 `<数据根>/runtime/listen.json`；不要猜端口）——CLI 通过 HTTP 驱动 server 内的 run
next_skills:
  - verify
---

# Workflow Ops

Workflow 是 **Agent 的执行资产**：我自己决定用不用、用哪个；**Engine 是唯一推进者**；**判定由平台出**——我不得自报通过。
分两半：**上半（0–5 节）怎么用**，**下半（6–9 节）怎么写**。

```text
任务来了 → 判断值得用 Workflow 吗
          ├─ 否 → 直接用 Skill / 工具
          └─ 是 → 找到或写 workflow.yaml → CLI 跑 → 看 status
                                    ├─ passed  → 交结果
                                    ├─ blocked → 交人类批 → approve 续跑
                                    └─ failed/aborted → 看 lastError → 决定重跑/换路
```

## 0. 先判断该不该用（省时间）

```text
步骤/分支/验收都明确，且会重复做   → 用 Workflow
方法本身不清楚                    → 先写/用 Skill，不要套 Workflow
一次性任务                        → 直接做，别建 workflow
某一步方法复杂                     → 方法留在 Skill 里，Workflow 只引用
```

Workflow 不是「更正式的做法」，它只在**流程有形状**时才比临场发挥更可靠。

## 1. 我有哪些 Workflow（发现）

三个来源，优先第二个：

```bash
# 1) 目录（离线可用；<数据根> Linux 为 ~/.local/share/proto-agent）
ls <数据根>/agents/<agent>/workflows/

# 2) 平台接口（带 description/version，最准）
curl -s "${PROTO_AGENT_API_BASE}/api/agents/<agent>/workflows"

# 3) agent.md 的 Workflows 小节（可能过期，只作线索）
```

选之前读该 workflow 的 `description` 与 `units`，确认**起点假设**（要不要先 Plan、会不会改资产、要不要人批、`spec` 是几）跟当前任务一致。

## 2. 跑一次（唯一入口）

```bash
CLI=<平台代码根>/dist/common/server/cli/workflow.js
node "$CLI" run --agent <工作区名> --workflow <id> --goal "<本次目标>" --api "$PROTO_AGENT_API_BASE"
```

`--api` 显式传 `$PROTO_AGENT_API_BASE`（平台每轮注入的真实地址）最保险：桌面版 `API_PORT=0`、端口随机，不传它 CLI 只能退回 `:8091`，连不上。

**定位 `<平台代码根>`**：用绝对路径，不要靠「向上找 package.json」——Agent 工作区在数据根下，向上没有 package.json，那种写法会解析成 `/` 并直接跑不通（实测）。

- CLI 只是**遥控器**：它 POST 给已运行的平台服务，run 在 server 里跑，我这条命令会**阻塞轮询**到终态（约 1.5s 一次）。
- 长的 run 用托管任务跑（`job.js add`），不要占着当前回合干等；命令被打断**不会**停止 server 侧的 run，用第 3 节接口复查。
- run 拥有**一个 Session**：每个 unit 一步，都在同一个 Session 里连续对话，UI 里能实时看。
- 平台服务必须起着（查活：`curl -s "${PROTO_AGENT_API_BASE}/api/health"`）。否则连接失败，不是 workflow 写错。**注意**：`node common/scripts/server.mjs` 只在我的**开发机**（平台源码检出根）成立——我的工作区里没有 `common/`，照抄必失败；要重启平台走 `POST $PROTO_AGENT_API_BASE/api/sessions/<id>/restart`，不要杀进程。
- **同一个仓库同时只允许一个 run**（锁在 git 目录里，工作树看不到）：第二个 run 立刻失败并报出「谁在占着」（workflow / 会话 / pid / 开始时间）。不排队——排队会让它拿着早已过期的取证在半小时后开工。要并行就换仓库（`--repo-root` 指到别的检出）。

### run 参数

| 参数 | 什么时候用 |
|---|---|
| `--success-criteria "a;b"` | 有可判定的验收点；分号分隔，会进每个 unit 的提示 |
| `--repo-root <path>` | **平台自开发**：让命令步骤的 cwd 和 `platform commit` 作用在平台源码树，而不是我的工作区 |
| `--from <unit>` | 只重跑尾部（如 verify→commit）；**只在全新 run 生效**，续跑时被忽略 |
| `--api <url>` | 平台地址。解析顺序 `--api` → `$PROTO_AGENT_API_BASE` → `$API_BASE_URL` → `$API_PORT`(缺省 8091)；桌面版必传 |
| `--permissions <preset>` | 收窄本次 Session（`read-only`/`workspace-write`/`danger-full-access`）；只能变窄，永远不会放宽 |
| `--runtime` / `--model` | 仅当本次**新建** Session 时可用 |
| `--session <id>` | 续跑已有 run（见 5 节）；与 `--runtime/--model/--permissions` 同时出现会直接报错 |

### run 期间我在做什么

每步平台会往同一个 Session 发一条「工作流步骤」提示，要求：**只做本步**；把结构化工件落到本步 `outputs` 点名的文件里（平台会逐个检查，缺一个就算没做完）；对话里只回 1–3 句结论，不粘 YAML、不复述上一步；**不判定自己这步是否通过**。

## 3. 读结果

终态输出一段 JSON：

```json
{ "status": "passed", "sessionId": "…", "currentUnit": null,
  "variables": { "goal": "…", "last_action_output": "…" },
  "runDir": "…/sessions/workflow-runs/<sessionId>", "lastError": undefined }
```

| status | 含义 | 我该做什么 |
|---|---|---|
| `passed` | 所有判定通过 | 汇报结果，别再说「可能没成功」 |
| `blocked` | 停在人工审批节点（退出码 **2**） | 见第 4 节，交人类决定 |
| `aborted` | 被中止：判定失败且走 abort（缺省）、人驳回、已回退 | 看 `lastError` + 第 5 节 |
| `failed` | 跑不完：重试/回溯次数耗尽、`max steps exceeded (500)` | 先定位根因，别原样重试 |

退出码：`0` passed，`1` 其它终态，`2` blocked。

### 平台自己做的四件事（写不写都在，别在 YAML 里重复声明）

```text
每步围栏      动作之后、判定之前，平台拿仓库真实状态比一次（server/workflow/perimeter.ts）：
              定义被改过（workflow.yaml sha 变了）→ 这步 FAIL，本轮作废
              历史被改写（HEAD 不是上一步的后代）  → 这步 FAIL
              提交超出写集（提交的文件不在可提交范围）→ 这步 FAIL
判定归平台    退出码 / 判据 / 评审结论由平台采集写盘，我只读
失败即回退    以 failed|aborted 结束的 run 自动撤掉本轮改动（server/workflow/rollback.ts）
批准有主体    写集只由带主体的批准产生：writeset: human → 只有人签；writeset: panel → 评审通过时签下它看过的 diff
```

回退只动**开跑后才变脏**的路径：已跟踪文件 `git checkout HEAD --`（先存 diff），新文件**搬进** `<runDir>/rollback/<时间戳>/files/` 不删，历史不动，别人的半成品不动；`blocked` 不回退。

### 细节去哪看（不用重跑）

```text
<runDir>/state.json              当前 status/currentUnit/context/history
<runDir>/trace.json              每次 unit_start 与判定（含 detail）
<runDir>/steps/<unit>.jsonl      单步流水
<runDir>/approvals/<unit>.json   批准记录（谁批的、批了哪些路径）
<runDir>/reviews/<unit>.json     评审团结论
<runDir>/rollback.json           回退结果（auto: true/false + 各列表）
sessions/attachments/<sessionId>/  各步落盘产出（也是给用户看的附件）
```

实时查询（CLI 断了也能查）：

```bash
curl -s "${PROTO_AGENT_API_BASE}/api/workflows/runs/<sessionId>"
curl -s "${PROTO_AGENT_API_BASE}/api/workflows/runs"      # 本次 server 的所有 run
```

`history[].gateDetail` 是判定给的理由——**先读它再决定下一步**，不要凭聊天记录猜。

## 4. blocked：人工审批（我不自己批）

只有 `writeset: human` 的流程会走到这里（默认值）。

1. 从输出里拿 `blockedUnit` 与 `sessionId`；
2. 读出这一步要做什么、要改哪些文件（`state.json` + 该 unit 的 yaml + `git status --porcelain`）；
3. 在对话里把 **待批的 unit、要改的范围、验收方式** 讲清楚，等明确决定；
4. 拿到决定后再动手：

```bash
# 批准（--paths 必须来自人类批准的范围）
node "$CLI" approve --session <sessionId> --unit <blockedUnit> --paths "agent.md;skills/foo/SKILL.md"

# 驳回（run 走 ABORT）
node "$CLI" approve --session <sessionId> --unit <blockedUnit> --reject --reason "范围太大"
```

- `--paths` 是**唯一**允许提交的集合：`platform commit` 只 stage 这些路径；不给路径，commit 直接拒绝并列出实际改动。
- 路径写仓库相对路径（`agent.md`、`skills/…`、改平台源码时写 `common/…`），不要绝对路径、不要 `..`。
- 批准会覆盖该 unit 此前的决定（回溯后重新批是正常的）。
- 批准后 CLI 继续阻塞到下一个终态；若是第二个审批节点，会再次 `blocked`。
- **人类没明确批准前，不得用 `run`、改 yaml 或用别的方式绕过。**

## 5. failed / aborted 怎么救

```text
1) 读 lastError + history[].gateDetail → 分清是「产出不达标」还是「流程/配置错」
2) 配置错（键名写错、跳转目标缺失、platform 子命令不存在）→ 加载期就该炸；先改 yaml，别重跑
3) 产出不达标 → 先修缺口，再续跑
4) 同一步第二次还失败 → 换路（换 workflow / 换 skill / 拆小目标），不要第三次原样重试
```

- **续跑**用 `--session <id>`（复用同一 Session 与 state.json，从停下的 unit 继续）；已做完的步骤不会重跑，人工审完继续时也不会把审批前那一步重做一遍。
- `lastError` 说「**出现了不是本轮产生的提交**」= 有别的进程/会话在同一个仓库里提交了东西，这一轮无法归因（不是写集越界）。先停掉并发的运行再重跑；别去改流程 yaml——改错了地方。
- **只重跑尾部**：全新 run 用 `--from <unit>`。
- 不要用 `run` 去「重来」一个 blocked 的 run：会从头开始并丢掉审批状态；blocked 只能 `approve`。

## 6. 写 workflow.yaml（spec 3）

位置：`workflows/<id>/workflow.yaml`。**新流程一律 `spec: 3`**；存量旧方言见第 8 节。

**一个节点 = 一件事 + 一次判定。动作 2 种，判定 4 种，别的都不存在。**

```yaml
spec: 3
name: <id>
description: <一句话：做什么、改不改资产、写集谁签>
inputs: [goal]                 # 声明性，给人和模型看的输入清单
writeset: human                # human（缺省，只有人批能定提交范围）| panel（评审通过即签写集，全自动）
units:
  - id: <unit-id>
    <动作>                     # run | skill | workflow | parallel，四选一
    <判定>                     # judge / criteria / panel / evidence，按需
    branch: { pass: <下一节点或 done>, fail: <节点> }
```

### 允许的键（写别的就加载失败）

```text
工作流级  spec / name / description / inputs / writeset / units
节点级    id / run / skill / workflow / parallel / outputs / judge / criteria / evidence / panel / branch / retry / timeout / terminal
并发步骤  id / run / skill / workflow / outputs / timeout
```

旧方言的键（`action` / `gate` / `failure` / `next` / `type` / `target` / `check` / `on_fail` / `set` / `capture` / `reviewers` / `version` / `gates` / `context` / `start`）在 `spec: 3` 里**直接报错**——它们是 v3.1 要删掉的东西，不是「被忽略」。

### 动作（这一节点做什么）

| 写法 | 含义 |
|---|---|
| `run: <命令>` | 平台直接跑一条命令，cwd = 本轮仓库根；**非 0 退出即失败**，输出进下一步上下文 |
| `run: platform check <name>` | 平台自带检查（见下），退出码归平台所有，模型伪造不了 |
| `run: platform commit [--message "…"]` | 只 stage 可提交范围（写集）里的路径再提交 |
| `run: platform rollback` | 撤掉本轮改动；此后本轮终态必为 aborted（已回退未提交） |
| `skill: <skill名>` | 起一轮会话用该 Skill 做事；**必须写 `outputs`**（会话没有退出码，不交文件 = 没做完） |
| `workflow: <流程id>` | 跑同 Agent 下的子流程（递归 >5 层算循环引用，直接报错） |
| `parallel: [ … ]` | 并发跑多步，全成功才继续；判定仍在外层，只做一次 |

`platform` 后面只能跟 `check` / `commit` / `rollback`，名字写错**加载期**就报错；`platform …` 后面不许挂 `&&`、`;`、`|`、`$`、反引号——要跑多条命令就拆成多个节点。并发步骤里不许 `platform commit` / `platform rollback`，也不许 `skill`（一轮 run 只有一条会话，两个 AI 步骤并发就是往同一会话里同时塞指令）。

### `platform check` 的 7 个名字（写错加载期报错）

```text
repo_clean             仓库工作树干净（开跑前置条件用它，别写 `run: git status --porcelain` 这种假检查）
repo_changed           本次 run 的仓库有未提交改动（平台自开发用这个）
agent_assets_changed   同上，为 Agent 工作区命名的旧名
asset_valid            工作区通过 AgentWorkspace 资产校验
revision_created       HEAD 相比 run 开始时变了（提交后用它）
tests_pass             平台自己跑仓库的 typecheck + 全量测试（900s 上限）
step_artifact          本步声明并落盘了产出文件
```

### 判定（这一节点怎么判）

| `judge` | 谁出结论 | 必填 |
|---|---|---|
| `exit` | 平台读退出码（`run` / `workflow` / `parallel` 的缺省） | — |
| `ai` | 独立判定会话，按判据库条目判（`skill` 的缺省） | `criteria: <条目>` |
| `panel` | 多 Agent 评审团投票 | 可配 `panel:` |
| `human` | 人批，无人决定时 run 停在 `blocked` | — |

- `skill` 节点**不能**用 `judge: exit`（没退出码，等于听模型自报做完了）→ 用 `ai` + `criteria`，或 `panel`。
- 纯判定节点（不跑动作）必须写 `judge: panel` 或 `judge: human`。
- `criteria` 只对 `judge: ai` 有意义，写在别处报错。

**判据库（内置 7 条）**：

```text
findings_grounded    自查结论：每条问题都有可复核的出处
evidence_grounded    取舍定级：留下的复核过，砍掉的写了理由
plan_sound           方案：改哪些文件、怎么改、怎么验、怎么回退
change_consistent    改动：与方案一致、最小、不留顺手改
report_complete      报告：结论、证据、遗留问题齐全
goal_met             通用：产出真的达成了本步目标
step_done            通用：声称做完的事，产出里确实做了
```

自己的判据写 `<agent>/criteria/<name>.yaml`（`description` / `pass_when[]` / `evidence[]`），同名覆盖内置。**魔法字符串不再有**：写着库里没有的名字，加载期直接报错。

**评审团 `panel` 能配的键**：

```yaml
judge: panel
panel:
  min_approvals: 2                 # 缺省 = 过半
  cross_agent: true                # 强制拉别的 Agent 评；也可写具体名字 "对齐研究"
  max_diff_chars: 200000           # 给评审员看的 diff 上限，超了会明说被截断
  max_backtracks: 1                # 不过时最多回去几次
  reviewers:
    - { name: 正确性与契约, focus: "…" }
    - { name: 回归与范围, focus: "…", agent: 对齐研究 }   # 指定谁评
```

- 要求跨 Agent 却凑不齐评审员 → **直接 FAIL**，不降级成自己评自己。
- 评审员在**对方自己的工作区**看 diff；本轮已落盘的产出（`outputs` 里的文件）以及最近那份交付物正文会进它们的提示——所以「方案评审」这种还没有 diff 的节点也成立。
- 结果落 `<runDir>/reviews/<unit>.json`。评审**只回答「这步能否过」**；写集由 `writeset` 决定（`panel` 时，通过即签下它看过的那份 diff，开跑前就脏的路径不签）。

### 产出与证据

- `outputs: [a.yaml, b.json]` —— 相对本次 run 的产出目录；**跑之前先清掉同名文件**（上一步的残留不算这次交的）；并发各步不许声明同一个名字。
- 二进制（图片、安装包）非空即算交付；判「交没交」只有一条规则：从文件头到尾扫到第一个既非零字节也非空白的字节。
- `evidence: [...]` —— 给 `judge: ai` / `panel` 的必读材料；材料不在就不判（报了不判 = 让判定器凭空猜）。

### 控制流

```yaml
branch: { pass: <节点>, fail: <节点> }   # token 只能小写字母开头；目标必须是存在的节点或 done
terminal: true                           # 本节点通过即结束整轮
retry: 1                                 # 或 { n: 2, backoff: 30 }（秒）
timeout: 600                             # 秒，只管命令行动作；子流程节点写它会被拒
```

- 判定只产出结论，**走哪条路写在 `branch` 里**；判定给的值不在 `branch` 的键里 → 这步失败，不会悄悄当成通过。
- 不写 `branch` 时：通过就顺延下一个节点；失败先消耗 `retry`，用完再走 `branch.fail`，两样都没有就停（该 run 失败，引擎兜底回退本轮改动）。
- `retry` 的粒度是**整个节点**；节点里有并发步骤就一起重做。

### 写完先自检，别急着跑

```bash
node -e 'import("<平台代码根>/dist/common/engine/workflow/index.js").then(async m=>{
  const w=await m.loadWorkflow(process.argv[1]);
  console.log("OK",w.name,w.units.map(u=>u.id).join(","))})' workflows/<id>
```

加载通过（键合法、unit id 唯一、跳转目标存在、`skill` 有 `outputs`、`ai` 有 `criteria`）再跑。

## 7. 最小示例

**只读流程**（不改资产，不需要人批）：

```yaml
spec: 3
name: site-audit
description: 只读巡检一个站点并出风险清单；不改任何资产。
units:
  - id: collect
    skill: search
    outputs: [evidence.yaml]
    criteria: evidence_grounded
    retry: 1
    branch: { pass: report }
  - id: report
    skill: verify
    outputs: [report.yaml]
    criteria: report_complete
    terminal: true
```

**全自动改代码**（评审团签写集，人不在场也能提交）：

```yaml
spec: 3
name: auto-fix
description: 自查 → 方案 → 方案评审 → 改 → 平台自验 → 改动评审 → 提交。
writeset: panel
units:
  - id: preflight
    run: platform check repo_clean
  - id: plan
    skill: plan
    outputs: [plan.yaml]
    criteria: plan_sound
    branch: { pass: plan_review }
  - id: plan_review
    judge: panel
    panel: { min_approvals: 2, cross_agent: true, max_backtracks: 2 }
    branch: { pass: fix, fail: plan }
  - id: fix
    skill: build
    outputs: [change.yaml]
    criteria: change_consistent
    branch: { pass: verify }
  - id: verify
    run: platform check tests_pass
    branch: { pass: review, fail: fix }
  - id: review
    judge: panel
    panel: { min_approvals: 3, cross_agent: true }
    branch: { pass: commit, fail: rollback }
  - id: rollback
    run: platform rollback
    terminal: true
  - id: commit
    run: 'platform commit --message "fix: 自动修复（评审团签署写集）"'
    terminal: true
```

**需要人批的流程**：`writeset: human`（缺省），在写资产前放一个纯判定节点 `judge: human`，再用 `platform commit` 提交（只认人批的路径）。

**Bad**：

```yaml
- { id: a, skill: plan, judge: exit }              # 会话没有退出码 → 加载期报错
- { id: b, skill: build }                          # 缺 outputs → 加载期报错
- { id: c, run: platform check agent_valid }       # 检查名不存在 → 加载期报错
- { id: d, skill: build, judge: ai }               # 缺 criteria → 加载期报错
- { id: e, action: { type: skill } }               # 旧方言键 → 加载期报错
```

## 8. 旧方言（spec 不到 3 的流程）

存量流程仍是旧写法，平台继续支持（`没有 spec` 就走旧解析），但**不要新建**：

| 旧写法 | spec 3 |
|---|---|
| `action: { type: skill, target: x }` | `skill: x` + `outputs` |
| `action: { type: platform, target: git_commit }` | `run: platform commit` |
| `action: { type: platform, target: git_rollback }` | `run: platform rollback` |
| `action: { command: "…" }` | `run: …` |
| `action: { workflow: x }` | `workflow: x` |
| `gate: { type: result, check: asset_valid }` | `run: platform check asset_valid` |
| `gate: { type: result, check: <自造名> }` | `judge: ai` + `criteria: <库里条目>` |
| `gate: { type: review, … }` | `judge: panel` + `panel: {…}` |
| `gate: { type: human }` | `judge: human` |
| `failure: { on_fail, max_retries, backtrack_to }` | `branch:` + `retry:` |
| `next: x` / `terminal: true` | `branch: { pass: x }` / `terminal: true` |
| `set` / `capture` / `{{var}}` 模板 | 已删；传参只走环境变量 |

旧方言的坑仍在：`check` 名字拼错不报错，会静默降级成模型自己判。**改旧流程时顺手迁到 spec 3**，迁移后用 6 节的自检命令验证加载通过。

## 9. 验收与踩坑

**验收**：加载通过（自检命令）；每个判定要么是 `exit`/`platform check` 的真证据，要么是具名 `criteria`/`panel`；`skill` 节点都有 `outputs`；会提交的流程写清 `writeset`；评审不过的 run 结束后工作区干净、隔离目录里有副本；实际跑到过 `passed`（没覆盖的用例写明原因）；改的是资产就按第 4 节申报批准。

**常见错误（都实际踩过）**：

```text
skill 节点没写 outputs        「做完了」变成听模型自报；加载期就报错
skill + judge: exit           会话没有退出码，等于没有判定
check 名拼错（旧方言）          静默降级成 judge；spec 3 改成 platform check 后加载期报错
平台自开发用错检查             改平台源码却用 agent_assets_changed → 提示「agent workspace 无改动」；该用 repo_changed
假前置检查 `git status --porcelain`  脏树上也退 0，永远 PASS；用 platform check repo_clean
parallel 里放 skill            两条线抢同一条会话；拆成顺序节点或子流程
parallel 里 commit/rollback    两条线同时改基线，说不清提交的是哪份
并发两步声明同一个 outputs      谁交的说不清；加载期报错
子流程节点写 timeout           子流程在同进程里跑，掐不掉；加载期就拒
输出全是零/空白的文件            不算交付（不看大小，只看到头到尾有没有实质字节）
用 run 重跑 blocked             会从头开始并丢审批；blocked 只能 approve
以为 CLI 退出=run 结束          CLI 只是遥控器；断了用 GET /api/workflows/runs/<sessionId> 复查
以为评审团批了就能随便提交       写集由 writeset 决定；human 模式下只认人批的路径
运行中改 workflow.yaml          围栏比到定义 sha 变了就作废本轮；改定义要换一轮 run
run 进行中改工作区（改名/换目录)   这一轮失败回退会把开跑后变脏的**全部**路径一起撤掉：已跟踪文件回 HEAD、新文件搬进隔离目录——不是你的改动也一起没。要改资产先等 run 结束（blocked 也算未结束，先 abort）
同一仓库并行跑两个 run           第二个直接失败（仓库级锁）；硬要并行就 `--repo-root` 指到另一份检出
把「不是本轮产生的提交」当越界      那是并发写入/别人手动提交，写集没写错；报错原文会点名贡献方，按它说的停并发再重跑
回退写成 git checkout/clean      平台已自动回退；要显式回退写 platform rollback（新文件进隔离目录，不删）
```

## 10. 与其他资产的关系

- 一步的**方法**写在 Skill 里；Workflow 只编排（顺序 / 分支 / 判定 / 审批 / 提交）。
- 本 Agent 的既有流程：`self-evolve`（自进化唯一一条，判据是「写得出改前/改后同尺对比」：运行错误 / 成功经验 / 长期观察 / 新要求 / 学做法）、`self-maintain`（维护唯一一条，写不出对比的：建新资产 / 补资料事实 / 修确定性缺陷）、`dev-iteration`（平台自开发）、`platform-dev-release`（平台发版）。优先复用，别重复造。旧的四条 `evolve-from-*` 加 `evolve-agent` 已合并进 `self-evolve`；`create-agent` / `learn-agent` / `repair-agent` 已合并进 `self-maintain`。learn 横跨两条：学做法进 evolve，补资料留 maintain。
- 判据（`criteria/*.yaml`）与检查（`platform check`）是**共享资产**：改判据影响所有引用它的流程，别在单个 yaml 里散写验收条件。
- 设计背景（为什么要 2 动作 × 4 判定、旧方言删了什么）见 `knowledge/wiki/workflow/workflow-model.md`。

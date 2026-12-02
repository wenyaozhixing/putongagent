---
name: job-ops
version: 1.0.0
category: ops
level: L1
description: 查后台任务（job）的全部信息——状态、退出码、日志、产物。一条 list 把定义+运行态合并成 JSON（含 logPath），再 tail 那个日志；不猜路径、不读源码、不空转等待。当用户问「后台那个任务怎么样了/跑到哪了/日志呢」，或醒来汇报后台结果、怀疑任务卡住时用本技能。
inputs:
  - agent（查哪个 Agent 的任务；缺省=全部）
  - session_id（可选，只关心本会话时用 jq 过滤）
  - job_id（可选，查单条时用，支持唯一前缀）
outputs:
  - 每条任务的 id / title / phase / exitCode / logPath / reason / detail
  - 日志尾部与产物路径
dependencies:
  - 平台运行中（地址取 `PROTO_AGENT_API_BASE`，缺省读 `<数据根>/runtime/listen.json`——桌面版端口随机，不要猜 8091）
next_skills:
  - project-ops
  - project-troubleshoot
---

# Skill: Job Operations（后台任务信息获取）

## 0. 一句话

**一条 `list` 拿全（定义 + 运行态 + logPath），再 `tail` 那个 logPath。完。**
不要猜路径、不要凭印象说「应该还在跑」、不要 `sleep` 等它。

## 1. 三份数据，一个入口

| 数据 | 位置（相对**平台根**） | 谁写 |
|---|---|---|
| 定义 | `runtime/jobs.json` | 登记时写（`job.js add` / `POST /api/jobs`） |
| 运行态 | `runtime/job-state.json` | JobWaiter 写：phase / pid / startedAt / exitCode / logPath / reason / detail / attempts |
| 日志 | `runtime/jobs/<id>.log` | 托管进程的 stdout + stderr，追加写 |

`list` 把前两份按 id 合并成一份 JSON —— **这是唯一需要记的入口**。

**平台根怎么算**（踩过，别猜）：`PROTO_AGENT_HOME` → 否则该目录有 `tsconfig.json`（源码检出）就用检出根 → 否则平台数据目录（Linux `~/.local/share/proto-agent`）。
**平台根 ≠ Agent 工作区**：工作区是 `<平台根>/agents/<名>`，差两级。开发态（源码检出）时数据根就是检出本身，所以 `runtime/` 在检出根下。

## 2. 四条路径（等价，按手边有什么挑）

**① 全量（推荐，`--agent` 可选）**

```sh
node "<平台根>/dist/common/server/cli/job.js" list --agent <agent名> \
  | jq '.[] | {id, title, phase, exitCode, logPath}'
```

**② 只看本会话**：CLI 没有 `--session`，用 jq 过滤（别为此去开新工具）：

```sh
node "<平台根>/dist/common/server/cli/job.js" list --agent <agent名> \
  | jq --arg s "<sessionId>" '.[] | select(.sessionId == $s)'
```

**③ HTTP**（平台在跑；桌面 UI 走的就是这条，无需 node）：

```sh
curl -s "$PROTO_AGENT_API_BASE/api/jobs?agent=<url 编码的 agent 名>"   # 列表（定义+状态合并）
curl -s "$PROTO_AGENT_API_BASE/api/jobs/<id>"                            # 单条（含状态）
```

**④ 中间结果 = 日志**：字段里已经给了绝对路径，别再拼：

```sh
tail -n 50 "<list 结果里的 logPath>"
```

## 3. phase → 下一步动作

| phase | 含义 | 你要做的 |
|---|---|---|
| `pending` / `running` / `firing` | 还没结束（`firing` = 正在叫醒会话） | 别下结论。要么等平台叫醒你，要么告诉用户「还在跑」 |
| `fired` | 已结束，真退出码在 `exitCode` | 读日志 → 按 exitCode + 日志结论汇报 |
| `failed` | 等待条件没等到/进程丢了（看 `reason`、`detail`） | 说清卡在哪 + 下一步；需要重跑就**新登记一条**，不要原地等 |
| `cancelled` | 被取消 | 一句话交代，不重跑 |

**exitCode=0 只是命令退出码**，不等于产物对：该看产物/测试结论就看，别拿退出码替结论。

## 4. 硬约束

- **id 是内部凭据**：不写进回复、不念给用户（界面自己显示「后台 N 条」）。
- **跨回合任务先登记再承诺**：先 `job.js add`（见每轮注入的后台任务契约），再说「跑完我回来说」。
- **回调那一轮只汇报结论**：读日志、说结论；不重跑任务，不顺手起新任务。
- **怀疑卡住**：先看 `<id>.log` 尾部 + 进程是否还在（`kill -0 <pid>`，pid 在 state 里），再考虑 `cancel`；不要反复 `list` 空转。
- **几秒钟能做完的事不用登记**；周期性的用 `schedule-ops`（Scheduler 管「什么时候开始」，Job 只管「什么时候结束、叫谁」）。

## 5. 反例

- ✗ 凭 id 猜 `<平台根>/runtime/jobs/<id>.log` → 平台根换了（安装态 vs 源码检出）就错；**用 list 给的 logPath**。
- ✗ 直接 `jq` 读 `job-state.json` 自己拼根 → 能读，但少了定义里的 `title`/`command`，且拼错根是高频事故。
- ✗ 「我看看进度」然后 `sleep 30` / `timeout 120` 等 → 平台会叫醒你；要等就告诉用户在跑。
- ✗ 醒来把「已结束」当成「应该结束了」→ phase 是唯一判据，`pending` 时日志可能还没生成。

## 6. 验收

- [ ] 拿到 `id / title / phase / exitCode / logPath`（一条命令，不拼路径）
- [ ] 结论有日志或产物做证据，不是「应该成功了」
- [ ] 回复里没出现 job id、没有过程流水账

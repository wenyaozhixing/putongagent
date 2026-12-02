---
name: job-ops
version: 1.2.0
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
| 日志 | `runtime/jobs/<id>.log` | 托管进程的 stdout + stderr，追加写；**运行中超上限（2MB）会被原地截断**，只留尾部并在开头标一行 |

三份数据都有寿命：终态任务（`fired`/`failed`/`cancelled`）超过保留期（默认 7 天，`PROTO_AGENT_JOB_RETENTION_DAYS` 可调，0=关）后定义/状态/日志会被自动清掉；删除任务（`job.js remove` / `DELETE /api/jobs/<id>`）同样会把日志一起删。所以「记录凭空少了」先看是不是过期清理，不是丢任务。

`list` 把前两份按 id 合并成一份 JSON —— **这是唯一需要记的入口**。

**时间字段一律照抄 `…Local`**：`createdAt` / `expiresAt` / `startedAt` / `firedAt` 是 UTC（`…Z`），同一份 JSON 里还有 `createdAtLocal` / `expiresAtLocal` / `startedAtLocal` / `firedAtLocal`（如 `2026-11-17 12:23:04+08:00`，已按用户时区换算并带偏移）。**报时间给用户就抄 `…Local`，不要自己把 `…Z` 减八小时**——2026-11-17 就是在这一步错的：`04:23:04Z` 被原样念成「从 04:23:04 跑到 04:28:03」，实际是本地 12:23–12:28。`…Local` 缺字段 = 那个值解析不了，此时不要猜时间。

**平台根怎么算**（踩过，别猜）：`PROTO_AGENT_HOME` → 否则该目录有 `tsconfig.json`（源码检出）就用检出根 → 否则平台数据目录（Linux `~/.local/share/proto-agent`）。
**平台根 ≠ Agent 工作区**：工作区是 `<平台根>/agents/<名>`，差两级。开发态（源码检出）时数据根就是检出本身，所以 `runtime/` 在检出根下。

## 2. 四条路径（等价，按手边有什么挑）

**① 全量（推荐，`--agent` 可选）**

```sh
node "<平台根>/dist/common/server/cli/job.js" list --agent <agent名> \
  | jq '.[] | {id, title, phase, exitCode, logPath, createdAtLocal, startedAtLocal, firedAtLocal}'
```

**② 只看本会话**：CLI 没有 `--session`，用 jq 过滤（别为此去开新工具）：

```sh
node "<平台根>/dist/common/server/cli/job.js" list --agent <agent名> \
  | jq --arg s "<sessionId>" '.[] | select(.sessionId == $s)'
```

**③ HTTP**（平台在跑，不用起 CLI）：

```sh
curl -s "$PROTO_AGENT_API_BASE/api/jobs?agent=<url 编码的 agent 名>"   # 列表（定义+状态合并）
```

**没有单条查询接口**：`GET /api/jobs/<id>` 不存在，返回的是路由兜底的 `404 {"error":"Not found"}`。
所以「404 / Not found」**不等于任务不存在**（地址写错、端口不对、服务在重启都长这样）。要单条就用 ①/② 的
list 加 `--id` 过滤；收到 404 一律当「这次没查成」，**绝不据此重新登记**（那是同一条构建跑两遍的来源）。

**④ 中间结果 = 日志**：字段里已经给了绝对路径，别再拼：

```sh
tail -n 50 "<list 结果里的 logPath>"
```

## 登记：`job.js add` 的参数与选型

调度（何时开始）归 `schedule-ops`；这里只登记「何时结束、结束叫谁」。**两种登记方式只能选一种**：

**A. 托管命令（推荐，跨平台）** —— 平台自己起进程、自己看退出码，进程一结束就叫醒会话，命令里不用做任何事。

```sh
node "<平台根>/dist/common/server/cli/job.js" add --agent <agent名> --session <会话 id> \
  --command "<命令>" [--cwd <工作目录>] [--title "<一句话>"] [--expires-in 45m]
```

**B. 自己跑、只登记观察条件** —— 命令已经在你手里（nohup、另一台机器、外部 CI），平台只看条件：

```sh
node "<平台根>/dist/common/server/cli/job.js" add --agent <agent名> --session <会话 id> \
  [--file <路径>] [--pid <n>] [--after 30m] [--hook] [--expires-in 45m]
```

| 参数 | 语义 | 什么时候用 | 别这么用 |
|---|---|---|---|
| `--command` / `--cwd` | 平台 spawn 这条命令（`--cwd` 是工作目录） | 构建/打包/部署/长测试——推荐路径 | 命令已经在会话里跑着（那会自动转后台，不必再登记） |
| `--file <路径>` | 该路径**出现**即满足 | 产物、done 标记文件 | 用它等「进程退出」——文件可能先于进程出现 |
| `--pid <n>` | 该 pid **消失**即满足（按 `kill(pid,0)` 判） | 你 nohup 起的命令，pid 拿得到 | pid 是 shell 的、命令自己 fork 后立刻退出（pid 会秒消失） |
| `--after 30m` | 登记后过这么久即满足（`30s`/`5m`/`2h`/`1d`，纯数字=秒） | 「过一会儿回来看一眼」 | 拿它当轮询——平台会叫醒你，不必自己等 |
| `--hook` | **只等任务自己打钩**，不参与任何轮询 | 外部系统跑完会调 `POST /api/jobs/<id>/complete` 或 `job.js complete <id>` | 用来等一个不会自己打钩的东西 —— 会一直等到 `--expires-in` |
| `--expires-in 45m` | 兜底期限（缺省 30m）：到点还没结束就终止进程并提醒一次（`--hook` 只提醒、不杀） | 总要给一个，防卡死 | 设得比实际耗时还短（会被提前终止） |
| `--instruction "<文本>"` | 叫醒时用这段文本代替平台拼的一行事实 | 需要让「醒来那一轮」知道下一步做什么 | 用它写「请把结果贴给用户」这类话术——报告语气由你自己掌握 |
| `--title` / `--batch` | 给人看的一句话 / 协作步骤的显示标记（不改变任务行为） | 让界面和回执能读懂 | 把 job id 写进标题 |
| `--id <id>` | 指定 id（缺省随机 UUID） | 重登同一条（补齐定义）、测试 | 用它在同一 id 上「重跑」——状态会被重置 |

- `--pid` 与 `--hook` 最容易混：前者等**进程消失**（平台自己探测），后者等**别人明确说结束**（平台不探测）。
- 返回里有 `job=<id>` 才算登记成功；没有就是没登记上，别对用户说「跑完我回来说」。
- 每次 `add` 都会写盘并由运行中的平台在 5s 内接管；`--expires-in` 只是兜底，不是「多久跑一次」（那是 schedule）。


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
- **`404` / `Not found` 不是判据**：单条查询接口不存在，看到它就是「这次没查成」——先按 ①/② 重新 list，绝不据此重新登记。
- **不要 `job.js remove` 一条还在跑的任务**：它会把定义/状态/日志一起删，进程也会被杀——要停就先 `cancel` 并跟用户说清楚。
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

## 7. 反例速查（新增两条）

- ✗ 看到 `404 Not found` 就说「任务查不到了」并重新登记 → 单条接口本来就不存在；先 list 过滤。
- ✗ 用 `--hook` 等一个不会自己打钩的命令 → 平台不轮询它，只能等到 `--expires-in` 才提醒一次。

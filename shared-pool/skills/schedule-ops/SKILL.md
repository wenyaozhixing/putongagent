---
name: schedule-ops
version: 2.1.3
category: ops
level: L1
description: 管理平台定时任务：创建、查询、修改、删除。用本地 CLI（schedule.js）一条命令搞定，不碰 HTTP/端口，也不需要读源码或查文档。当用户说「每天/明天/X 分钟后 让某 Agent 做某事」，或要查看/改/删定时任务时用本技能。
inputs:
  - action (list|create|update|delete)
  - task_id (update/delete 需要，可为唯一 id 前缀)
  - agent (create 需要)
  - schedule (cron 表达式)
  - prompt (任务提示词)
  - enabled (可选，默认 true)
  - timezone (可选；不填=系统时区)
outputs:
  - 任务列表（含下次执行时间与上次结果）或单个任务
dependencies:
  - 本机有 node（平台内置）
next_skills:
  - project-ops
---

# Skill: Schedule Operations

## 0. 一句话

**把用户的话翻成一条 `add` 命令 → 跑掉 → `list` 确认。完。**

不要去读 croner、不要查端口、不要打开 `schedules.json`、不要 `sleep` 等它触发。

> **只调度，不代做。** 任务到点要做什么，是你写进 `prompt` 的一段文字，由**到点时新起的那个 session**去执行 —— **你现在不需要去做那件事**，也不需要先把它的产物（页面、脚本、目录）准备好。除非用户明确说"现在就顺手做好"。

命令本体：

```bash
node "$ROOT/dist/common/server/cli/schedule.js" <list|add|update|remove> …
```

`$ROOT` 是平台注入的环境变量，指向 payload 根（开发态=仓库根，安装态=`<安装目录>/resources`）。**不要猜路径，更不要猜端口。**

**运行时/模型**：任务默认跟随目标 Agent 的 `.agent/runtime.yaml`；要为这条任务单独指定，加 `--runtime <id> --model <id>`（`add`/`update` 都支持；不填即跟随 Agent）。

**改已有任务**：`update <id> [--cron "<新表达式>"] [--prompt <文本>] [--timezone <tz>] [--runtime <id>] [--model <id>] [--enabled false]`，`<id>` 可用唯一前缀。
改时间用 **`--cron`**（与 `add` 同名）；**只改你写出来的字段**，其余保持原样。
一个可改字段都没给（或旗标名写错）会直接报 `error:`，不会假装成功——看到成功却觉得没改，先 `list` 复核。

## 1. 把用户的话直接翻成命令

| 用户怎么说 | 你要跑的 |
|---|---|
| "每天 9 点让 X 做 Y" | `add --agent X --cron "0 9 * * *" --prompt "Y"` |
| "工作日 9 点…" | `--cron "0 9 * * 1-5"` |
| "每 30 分钟…" | `--cron "*/30 * * * *"` |
| "每周一 8 点…" | `--cron "0 8 * * 1"` |
| **"3 分钟后 / 今天 18:39 / 明天 9 点，做一次 Y"** | 见 §2 —— 平台**没有一次性任务**，写死时刻 + 让任务自删 |
| "我有哪些定时任务" | `list` |
| "用 X 运行时 / 指定模型跑" | `add … --runtime <id> --model <id>`（可选；不填跟随 Agent 的 `runtime.yaml`） |
| "改一下 / 删掉" | `update <id>` / `remove <id>`（<id> 可用唯一前缀；改时间用 `--cron`） |

## 2. 一次性任务（平台没有 one-shot —— 用手上这套）

把目标时刻填进 **分 时 日 月**，再让任务**跑完把自己删掉**：

```bash
# 算时刻：date -d '+3 minutes' '+%M %H %d %m'   ← 一行就出
node "$ROOT/dist/common/server/cli/schedule.js" add --agent <A> \
  --cron "<分> <时> <日> <月> *" --id <短id> \
  --prompt "<要做什么>。做完后运行：node \"$ROOT/dist/common/server/cli/schedule.js\" remove <短id> —— 这是一次性任务，不删会明年同日再跑。"
```

- **`--id <短id>`**（如 `clock-once`）起个能认的名字，自删命令里才好引用。
- **不用传 `--timezone`** —— 不填就是系统时区（见 §4）。
- 写死"日+月"本身也是保险：万一自删没成功，也是**明年**才再跑，不是明天。

## 3. 确认生效（一条命令，别睡等）

```bash
node "$ROOT/dist/common/server/cli/schedule.js" list
```

看到 `nextRunAt` 且时刻对 → **注册上了**（调度器一个对账周期内认它）。**不要 `sleep` 等到它触发** —— 那是白占你的时间。要立刻验证，让用户在 UI 点「立即执行」。

**报时间给用户抄 `nextRunAtLocal` / `lastRunAtLocal`**：`nextRunAt` 是 UTC，同一份 JSON 里另给了本地写法（如 `2026-11-18 09:00:00+08:00`）。别自己拿 `…Z` 换算—— 那一步错过（参考 `job-ops` 的 2026-11-17）。

## 4. 不用做的事（省掉这些探索）

- **不用读 croner 源码 / 不用查它支持什么** —— 上面就是全部用法。
- **不用查端口** —— CLI 不碰 HTTP。
- **不用打开 `schedules.json`** —— 格式 CLI 管，写错它会报错且不写入。
- **不用判断"后台进程会不会被杀 / DISPLAY / 端口占用"** —— 那是任务内容的事，交给到点那个 session；真失败了它自己会报。
- **时区**：不填 → **系统时区**（跑平台那台机器的本地时区），**不是 UTC**。别为此翻源码。

## 5. Cron 速查

```text
┌──────────── 分钟 (0-59)
│ ┌──────────── 小时 (0-23)
│ │ ┌──────────── 日 (1-31)
│ │ │ ┌──────────── 月 (1-12)
│ │ │ │ ┌──────────── 星期几 (0-7, 0 和 7 都是周日)
│ │ │ │ │
* * * * *
```

`0 9 * * *` 每天 9:00 ｜ `0 9 * * 1-5` 工作日 9:00 ｜ `*/30 * * * *` 每 30 分钟 ｜ `0 9,18 * * *` 每天 9 点和 18 点 ｜ `0 0 1 * *` 每月 1 号。

**粒度是分钟**（没有秒）。"3 分钟后"就是下一个分钟点。

## 6. 写 prompt 的规矩

到点那个 session 是**全新的、没有上下文**：prompt 必须**自包含** —— 谁、做什么、什么算成功、做完还要干什么（比如 §2 的自删）。别指望它知道你刚才聊过什么。

## 7. Decision Rules

| 情况 | 处理 |
|---|---|
| cron 无效 | CLI 会报错并**不写入**；改对再跑 |
| 用户只说了"每天做 XXX" | 按 §1 直接翻，别追问；除非 Agent 名或"做什么"确实不清 |
| 用户说"现在就跑一次" | 让 Ta 在 UI 点「立即执行」（CLI 不做——那要起 Session） |
| 任务不存在 | `list` 让用户挑，别猜 id |
| 用户说"先别跑 / 暂停" | `update <id> --enabled false` —— **别删**，他说不定只是暂时不要 |
| 改 / 删 | `update` / `remove`，先 `list` 找到 id 前缀，**确认后**再跑 |

## 8. Anti-Patterns

- ❌ **现在就把任务内容做了**（写页面、起服务、测一遍）—— 那是到点那个 session 的事。你只写 prompt。
- ❌ **`sleep` 等到它触发**来"验证" —— 用 `list` 看 `nextRunAt` 就够。
- ❌ 手工 `curl http://localhost:<port>/api/schedules` —— 端口随机，本技能的存在就是为了不碰它。
- ❌ 直接编辑 `runtime/schedules.json` 或去改 `schedule-state.json`（后者是调度器写的）。
- ❌ 不验证 cron 就创建；不确认就删除。

## 9. Examples

**每天**（用户："每天早上 9 点让 wechat-agent 搜 AI 新闻"）

```bash
node "$ROOT/dist/common/server/cli/schedule.js" add \
  --agent wechat-agent --cron "0 9 * * *" --prompt "搜索并整理今天最新的 AI 新闻"
```
→ 然后 `list` 确认 `nextRunAt` 是明天 09:00。汇报："已创建，下次 明天 09:00。"

**一次性**（用户："3 分钟后起一个 web 电子时钟"）

```bash
# date -d '+3 minutes' '+%M %H %d %m'  →  39 18 24 09
node "$ROOT/dist/common/server/cli/schedule.js" add --agent meta-agent \
  --cron "39 18 24 09 *" --id clock-once \
  --prompt "启动一个本地 web 电子时钟（写一个显示当前时间的 HTML 页面并用 python3 http.server 在 127.0.0.1:8899 后台常驻），确认可访问后运行：node \"$ROOT/dist/common/server/cli/schedule.js\" remove clock-once（一次性任务，必须删）。"
```
→ `list` 确认；汇报访问地址与触发时刻。**不要现在就去把那个时钟做出来。**

**查看**：`list` → 逐条给出 id 前 8 位、agent、cron 的人话、启用状态、`nextRunAt`、上次结果。

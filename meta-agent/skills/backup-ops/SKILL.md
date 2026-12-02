---
name: backup-ops
version: 1.0.0
category: ops
description: 备份 / 换机迁移 / 装砸了回滚一个 Agent —— 用平台自带的 agents.js export|import 打成一个 .zip 或装回来。当用户说「备份这个 agent」「换电脑怎么搬」「升级后坏了怎么退回去」「导出一个 agent 给同事」「把历史对话一起带走」时用本技能。
inputs:
  - 动作：备份 / 迁移 / 回滚 / 只带会话
  - 目标 Agent 名（缺省 = 你自己）
outputs:
  - 一个 .zip（资产快照 + 可选会话/附件/记忆）或导入后的工作区
dependencies:
  - 平台 payload 的 $ROOT（内附 agents.js CLI）
  - git（导出与导入都靠 git bundle）
next_skills:
  - self-upgrade
---

# Skill: 备份 / 迁移 / 回滚（backup-ops）

## 1. 是什么 / 不是什么

- **是**：把一个 Agent 压成一个 `.zip`（`export`），或把它装回 `agents/`（`import`）。三个用途共用同一套命令：**备份、换机迁移、装砸了回退**。
- **不是** `create-agent` / fork：那两个建**新** Agent。本技能搬**已有的**它。
- **不是** `self-upgrade`：那个把资产对齐模板。回退用的是这里的包（或 git），不是把模板再推一遍。
- **不是备份平台**：平台级密码（`<agentsRoot>/.platform/passwords.json`）、模型连接密钥、定时任务都不在包里。

## 2. 两条命令

`agentsRoot` 不用猜：**你的 cwd 就是 `<agentsRoot>/<你的名字>`**，`cd ..` 就是 agents 目录。

```bash
CLI="$ROOT/dist/common/server/cli/agents.js"
node "$CLI" export <name> --out <工作区外的路径>/<name>-$(date +%Y%m%d).zip
node "$CLI" import <file.zip> [--name <new>] [--on-conflict abort|replace|rename] [--no-state]
```

`export` 的 `--out` 缺省是 **cwd**（也就是你的工作区里）——一律显式给工作区外的路径：包留在工作区既占地方，又容易被误当资产。

## 3. 包里有什么（决定你勾哪些开关）

| 内容 | 在包里 | 开关 |
|---|---|---|
| 资产（`agent.md` / `skills/` / `knowledge/` / `workflows/` / `scripts/` … 已跟踪的全算；未跟踪但落在 9 个资产目录里的也算） | `repo.bundle`，**1 个提交、不含 git 历史** | 必选；`--no-assets` 只做数据备份（这种包**导入不回来**） |
| 会话正文（`sessions/<id>.json`、`<id>.<exec>.ndjson`） | zip 内 `sessions/` | 默认带；`--no-sessions` 关 |
| 附件原件（`sessions/attachments/`） | 同上 | 默认带；`--no-attachments` 关（**唯一会失控的体积**） |
| 记忆（`memory/`） | zip 内 `memory/` | 默认带；`--no-memory` 关 |
| git 全部历史 | 只有 `--with-history` 才有 | 整机迁移 / 要保留演进轨迹时才开 |
| `artifacts/`、`node_modules/`、`.venv/`、`__pycache__/`、`sessions/env/`、`sessions/workflow-runs/`、`.agent/local.json` | **永远不进包** | — |

`--no-state` = 会话、附件、记忆三样全不带（只要资产）。

为什么用 bundle 而不是拷目录：**文件模式**由 git 保证。手工 zip 会把 `100755` 的脚本变成 `644`，导入后工作区立刻脏、**无法 fork**。

## 4. 五个配方

**A. 备份**（丢了就得重做的那种资产）

```bash
node "$CLI" export <name> --out ~/备份/agents/<name>-$(date +%Y%m%d).zip
```

工作区脏也照导：快照就是「现在的样子」，全程不动你的索引与历史，包内的内容仍是一个干净提交。

**B. 换机迁移**（连对话和记忆一起走）

```bash
# 旧机
node "$CLI" export <name> --with-history --out /media/u盘/<name>.zip
# 新机
node "$CLI" import /media/u盘/<name>.zip
```

新机上没有旧机的模型连接 → 导入会把这个 `model` 擦掉并提示重选。这是**预期**（否则是指向空连接的死引用），不是导入失败。

**C. 装砸了 / 改坏了要回退**

1. 先确认手上有包（**备份是回退的前提**）；没有包就走 git。
2. `node "$CLI" import <包.zip> --on-conflict replace` —— 旧的被挪到 `<agentsRoot>/.replaced-<name>-<时间戳>`，**不删**；装完不满意还能拿回来。
3. 只坏了一个文件、没换过版本：`git revert <commit>` 或 `git checkout <commit> -- <path>` 更小更快。**不许** `git reset --hard`：会连别的未提交改动一起抹掉。

**D. 只发资产当模板**（对方从空对话开始）

```bash
node "$CLI" export <name> --no-state --out ...
```

**E. 先看多大再决定**

`export` 直接打印 KB 与 warnings；包超过 20MB 会**点名最大的几个资产**。附件常常几百 MB —— 只想带对话就先 `--no-attachments`。

## 5. 判断与坑（按踩到的频率）

| 情况 | 怎么办 |
|---|---|
| 同名 Agent 已存在 | 默认 `abort`（拒绝，不覆盖）。覆盖 → `--on-conflict replace`（旧包挪到 `.replaced-*`）；并存 → `--on-conflict rename`（自动改 `<name>-2`）或 `--name <新名字>` |
| 想导入覆盖 `meta-agent` | 平台**硬拒绝**。元智能体回退走自己的 git 提交；确实要装一份用 `--name meta-agent-<x>` |
| 包里缺 `repo.bundle` | 那是 `--no-assets` 的数据备份，**导入不回来** |
| 包里缺 `skills/self-improve/SKILL.md` | 导入会被拒绝（装进来也没法自进化） |
| 有文件没进包 | 它们是**未跟踪**文件（`work/`、`tmp/`、顶层 `*.zip` …），只在 warnings 里被点名。真要带走 → 先 `git add` 提交，或挪进 `skills/ knowledge/ scripts/` 等资产目录 |
| `--with-history` 包巨大 | 历史里的产物也被带走了。不是整机迁移就别开 |
| 导入后工作区该不该干净 | 该。改名、擦模型这些改写平台已经**提交**了；导入结果是干净、可 fork 的工作区 |

## 6. 做完报告什么

- 包在哪、多大、带了哪几样（资产 / 会话 / 附件 / 记忆 / 历史）；
- warnings 有几条、点名了哪些没进包的文件；
- 导入：装成了谁（是否改名）、旧的挪到哪（`replace` 时）、模型是不是要重选；
- 回退：回到哪个 revision、现在 `git status` 干净吗。

别只说「备份好了」—— 包路径和大小是用户唯一能自己核对的东西。

## 7. 反模式

- ❌ 手工 `zip -r` 整个工作区 —— 丢可执行位、把 `.git` 在途索引一起打包、导入后不能 fork。
- ❌ 把包 `--out` 落在工作区里。
- ❌ 回退用 `git reset --hard` 或删目录重装 —— 会抹掉别人和未提交的活儿；`--on-conflict replace` 本来就把旧的留好了。
- ❌ `--on-conflict replace` 之前不先 `export` 一份（覆盖能回头，但先留退路更省事）。
- ❌ 把「导入」当「新建 Agent」—— 新建是 `create-agent` 的 fork。
- ❌ 迁移后发现模型空了就以为导入失败 —— 那是「本机」的承诺搬不走，重选一次即可。

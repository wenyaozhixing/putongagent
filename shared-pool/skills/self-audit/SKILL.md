---
name: self-audit
version: 2.0.0
category: meta
description: 审一个 Agent（缺省=自己）的能力资产有没有悬空引用、空壳、模板漂移、重复、坏 frontmatter、workflow 加载不了——每条都给能复跑的命令证据，出 P0/P1/P2 清单。当用户说「过一遍技能」「看看有没有重复或缺失」「这 Agent 健康吗」，或准备大改资产前想摸清现状时用本技能。
inputs:
  - 目标 Agent 工作区（缺省 = 自己）
  - 审计域（缺省 = skills + workflows + agent.md；可选 knowledge / evaluation）
outputs:
  - P0/P1/P2 分级缺口清单，每条带证据命令行与输出
  - 明确写出「本次没审什么」
dependencies:
  - agent 工作区布局：agent.md / skills/ / workflows/ / knowledge/ / evaluation/
  - 模板源：/home/ylb/projects/self-improve-agents/meta-agent（元智能体）或 .../agents/<name>
  - 判 workflow 能否加载时用平台 dist 的 loadWorkflow
next_skills:
  - self-improve
  - self-maintain
  - self-upgrade
---

# Self-Audit（审资产，不动资产）

## 1. 是什么 / 不是什么

```text
负责    找出能力资产的真实缺口，并给一条能复跑的命令当证据
不负责  修（交 self-improve / self-maintain）· 把「我觉得」写成缺口 · 裁决合并重复（那是人的决定）
```

审计的价值全在**证据可复跑**：拿掉结论，别人照着命令跑一遍，应该看到同一个事实。
「这个技能写得不好」不是缺口；「这个技能 24 行、没有 inputs/outputs、单技能跑起来得不到方法」才是。

## 2. 六个必查项（每项都带命令）

变量：`AG=<被测工作区>`，`TPL=<该 Agent 的模板源>`。

### 2.1 悬空引用（P0）

agent.md 让你去哪读，那个技能就得在。

只看任务表的 SKILL 列（全篇抓反引号会把 `git status`、`--agent`、`timeout` 这类命令词一起捞出来，噪音大到没法用）：

```sh
cd "$AG"
awk -F'|' '/^\|/ {print $(NF-1)}' agent.md | grep -o '`[a-z][a-z0-9-]*`' | tr -d '`' | sort -u |
  while read n; do [ -f "skills/$n/SKILL.md" ] && continue
                   [ -f "$TPL/skills/$n/SKILL.md" ] && echo "缺件(模板有): $n" || echo "悬空: $n"; done
```

表里混着的命令词（例如「`self-upgrade`（`audit` 无参…）」里的 `audit`）会落到第二类，看一眼就能排除。

反向（`skills/` 里有、任务表没人提）不算硬伤，记下来问「还需要吗」。

**判据**：悬空 = 说明书指向不存在的能力 = 执行到那步必然读空。补技能或删引用，二选一，别留中间态。

### 2.2 空壳（P0/P1）

```sh
wc -l skills/*/SKILL.md | sort -n | head
```

- **<30 行**：几乎不可能过 `skills/_spec/SKILL_SPEC.md` 的十维（Scope / Input / Reasoning / Process / Decision / Rules / Examples / Output / Evaluation / Collaboration，要 ≥8）。
- 对照自查：缺 inputs / outputs / 判断分支 / 验收方式，就是「名字在、能力不在」——它照样进能力清单，看着唬人，真调用时模型拿不到方法。

**判据**：用得多的空壳 = P0，冷门的 = P1。别一次全线重写，先写最常用的那个。

### 2.3 模板漂移（P1）

模板是这个 Agent 的出厂配置，漂了以后新建的 Agent 会继承旧毛病。

```sh
diff <(ls "$TPL/skills") <(ls "$AG/skills")      # 目录层差集
md5sum "$TPL/agent.md" "$AG/agent.md"             # 说明书是否同版
for d in skills/*/; do n=$(basename "$d"); diff -q "$TPL/skills/$n/SKILL.md" "$d/SKILL.md" 2>/dev/null; done
```

**判据**：模板有、工作区没有 → 缺件（P1）；工作区有本地改动 → 正常（自进化的产物），别按模板覆盖回去。

### 2.4 重复（只报，不合并）

抓法：比一级/二级标题，看是不是同一件事写了两份说明书。

```sh
for n in 候选1 候选2; do echo "## $n"; grep -m8 '^#\{1,2\} ' skills/$n/SKILL.md; done
```

**判据**：该合并的是「同一件事两份说明书」；「同一循环的不同入口」（发现 / 记录 / 沉淀 / 改）**不该合并**——砍入口的代价比多读一个技能大。合不合并要人批。

### 2.5 frontmatter（P0）

```sh
for d in skills/*/; do
  [ -f "$d/SKILL.md" ] || { echo "无 SKILL.md: $d"; continue; }
  head -8 "$d/SKILL.md" | grep -q '^description:' || echo "缺 description: $(basename "$d")"
done
```

平台只认 `name` / `description` / `version` / `category`；缺 `description` 的技能在能力清单里是条没说明的条目，等于隐身。

### 2.6 workflow 能否加载（P0）

yaml 写得再顺眼，加载不了就是零。

```sh
node --input-type=module -e '
const e = await import("/home/ylb/projects/self-improve-agents-dev/dist/common/engine/workflow/index.js");
const { readdirSync } = await import("node:fs");
for (const d of readdirSync("workflows")) {
  try { await e.loadWorkflow(`workflows/${d}/workflow.yaml`); console.log("✓", d); }
  catch (err) { console.log("✗", d, err.message.slice(0, 120)); }
}'
```

## 3. 输出格式

```markdown
## 结论（3 行内）
最要紧的 2–3 条：哪里坏了、坏了会怎样。

## P0 硬伤
| 缺口 | 证据（命令 → 输出） | 修法 |

## P1 影响干活
| 缺口 | 证据 | 修法 |

## P2 体面
| 缺口 | 证据 | 修法 |

## 本次没审
knowledge 内容准确性、evaluation 覆盖度、记忆是否过期……（写清边界，别让人以为审全了）
```

## 4. 验收（怎么算这次审计成立）

- 每条缺口都能被一条命令复现，命令与关键输出都进表格。
- 至少做一次反向验证：挑一个「看着可疑其实是设计」的东西，说明为什么不报。
- 报的 P0 数量与修复建议一一对应；没有对应动作的别报 P0。

## 5. 已知坑

- **`skills/_spec/` 不是技能**（没有 SKILL.md），扫描时跳过，别见目录就当能力。
- 模板与工作区**逐字节不同是常态**：自进化会让工作区比模板新。只有「模板有、工作区没有」才叫缺件。
- 别拿 `git status` 里的改动当缺口——那可能是别人正在做的事。

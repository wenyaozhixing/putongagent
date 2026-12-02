# 工作流引擎文档

## 概述

工作流引擎是一个通用的 `Unit = Action + Gate` 流程执行系统。核心设计原则：

- **Engine 唯一推进**：流程由 Engine 统一调度，不允许外部跳步
- **Unit = Action + Gate**：每个步骤 = 执行动作 + 门禁判定
- **File-first**：流程定义从 `workflows/<name>/workflow.yaml` 加载

## 架构图

```
┌─────────────────────────────────────────────────────────┐
│                    Workflow Definition                   │
│                  (workflow.yaml)                         │
├─────────────────────────────────────────────────────────┤
│  Units: [step1, step2, step3, ..., stepN]               │
│  Skills: {name: {command/python}}                       │
│  Gates: {name: {command/python}}                        │
│  Context: {initial variables}                           │
│  Goal: {check, backtrack_target, max_cycles}            │
└─────────────────────────────────────────────────────────┘
                           │
                           ▼
┌─────────────────────────────────────────────────────────┐
│                        Engine                           │
├─────────────────────────────────────────────────────────┤
│  state:                                                │
│    current_unit: "step1"                                │
│    status: running|passed|failed|aborted|blocked        │
│    context: {...}                                       │
│    history: [ExecRecord, ...]                           │
│    retries: {unit_id: count}                            │
│    session_id: "agent session"                          │
│                                                         │
│  逻辑:                                                  │
│    while status == "running":                           │
│      execute action → evaluate gate → resolve           │
└─────────────────────────────────────────────────────────┘
```

## 核心概念

### Unit（单元）

一个 Unit 由三部分组成：

```yaml
- id: step1                    # 唯一标识
  action: {skill: step1}       # 执行动作
  gate:                        # 门禁判定
    check: gate1
    on_fail: retry
    max_retries: 3
  next: step2                  # 下一步（可省略，默认顺序）
```

### Action（动作）

Action 支持四种类型：

| 类型 | 语法 | 说明 |
|------|------|------|
| command | `{command: "bash {{var}}"}` | 执行 shell 命令 |
| skill | `{skill: "step1"}` | 调用注册的 skill 函数 |
| python | `{python: "module.func"}` | 调用 Python 函数 |
| sub_workflow | `{sub_workflow: "other"}` | 调用子工作流 |

### Gate（门禁）

Gate 支持五种判定方式：

| 类型 | 语法 | 说明 |
|------|------|------|
| command | `{check: {command: "test -f file"}}` | exit0=PASS |
| python | `{check: "my_gate"}` | 调用注册的 gate 函数 |
| model | `{type: "model", prompt: "..."}` | 调用 LLM 判定 |
| human | `{type: "human", prompt: "..."}` | 交互式确认 |
| branch | `{branch: {"token": "target"}}` | 按输出分流 |

### Gate Result（判定结果）

```python
GateResult.PASS      # 通过 → 进入下一步
GateResult.FAIL      # 失败 → 按 on_fail 处理
GateResult.BRANCH    # 分支 → 跳转到指定 unit
GateResult.CONTINUE  # 继续 → 循环执行当前 unit
GateResult.ABORT     # 中止 → 整个工作流停止
GateResult.BLOCKED   # 阻塞 → 等待人工介入
```

## 控制流

### 顺序执行

```yaml
units:
  - id: step1
    next: step2
  - id: step2
    next: step3
  - id: step3
```

### 分支

```yaml
- id: check_env
  gate:
    check: {command: "echo $ENV"}
    branch:
      "prod": deploy
      "staging": test
      "dev": local
```

### 循环重试

```yaml
- id: build
  gate:
    check: gate_build
    on_fail: retry           # 失败后重试
    max_retries: 3           # 最多重试 3 次
```

### 修复重试

```yaml
- id: fix_code
  gate:
    check: gate_lint
    on_fail: repair          # 失败后执行修复
    max_retries: 2
    repair:                  # 修复动作
      skill: auto_fix
```

### 回溯

```yaml
- id: step5
  gate:
    check: gate5
    on_fail: backtrack
    on_fail_target: step2    # 回溯到 step2 重跑
```

### 失败耗尽兜底

```yaml
gate:
  on_fail: retry
  max_retries: 3
  on_fail_exhausted:        # 重试耗尽后的兜底策略
    type: ai                 # 用 AI 判断
    prompt: "问题: {{ last_gate_detail }}。继续修复还是放弃？"
    repair: {skill: ai_repair}  # 可选：AI 执行修复
```

兜底类型：

- `ai`: 调用 LLM 判断 continue/repair/abort
- `repair`: 执行修复动作后重试
- `backtrack`: 回溯到指定单元

## 全局 Goal

Goal 是工作流级别的目标判据，用于判断"走完流程 ≠ 达成目标"的情况：

```yaml
goal:
  check: gate_goal                    # 全局目标 gate
  backtrack_target: step6             # 未达成时回溯到哪里
  max_cycles: 3                       # 最大收敛轮数
  advance: true                       # 可选：中途满足即提前通过
```

流程：
1. 所有 Unit 执行完毕，status = passed
2. 检查 goal.check 是否通过
3. 未通过 → 回溯到 backtrack_target，重跑收敛
4. 达到 max_cycles → 终止（failed）

## 持久化与恢复

### 状态文件

```
run_dir/
├── state.json          # 运行时状态（current_unit, status, context, session_id）
├── engine.log          # 执行日志
├── workspace/          # 工作区
└── checkpoints/        # 快照（context + workspace）
    ├── step1/
    └── step2/
```

### 恢复执行

```bash
# 从上次中断处继续
python3 scripts/daily_workflow.py --resume --run-dir runs/daily-20260904

# 从指定步骤重跑
python3 scripts/daily_workflow.py --retry-from step3 --run-dir runs/daily-20260904
```

## 日志记录

### 文件结构

```
run_dir/
├── engine.log           # 主日志（时间戳 + 消息）
├── state.json           # 运行时状态
├── trace.json           # 完整执行轨迹（JSON）
├── steps/               # 每步详细日志
│   ├── step1.jsonl      # JSON Lines 格式
│   ├── step2.jsonl
│   └── ...
└── checkpoints/         # 快照
```

### 主日志 (engine.log)

```
[10:30:45] 🚀 Workflow[daily-article] start=step1
[10:30:45] ▶ Unit: step1
[10:30:46]   ✅ action=OK | gate=PASS
[10:30:46] ▶ Unit: step2
...
[10:45:00] 🏁 结束 status=passed steps=7
```

### 结构化日志 (steps/*.jsonl)

每步一个 JSONL 文件，记录详细事件：

```jsonl
{"ts": "2026-09-04T10:30:45.123", "event": "start", "unit": "step1"}
{"ts": "2026-09-04T10:30:45.124", "event": "action_start", "type": "skill", "name": "step1"}
{"ts": "2026-09-04T10:30:46.456", "event": "action_end", "type": "skill", "name": "step1", "ok": true, "duration_ms": 1332, "output_len": 150}
{"ts": "2026-09-04T10:30:46.457", "event": "gate_start", "check": "gate1"}
{"ts": "2026-09-04T10:30:46.789", "event": "gate_end", "check": "gate1", "verdict": "PASS", "duration_ms": 332}
{"ts": "2026-09-04T10:30:46.790", "event": "resolve", "action_ok": true, "gate_verdict": "PASS"}
{"ts": "2026-09-04T10:30:46.791", "event": "end", "unit": "step1", "total_ms": 1668}
```

### 事件类型

| 事件 | 说明 |
|------|------|
| `start` | 步骤开始 |
| `action_start` | Action 执行开始（含 type, name） |
| `action_end` | Action 执行结束（含 ok, duration_ms, output_len） |
| `gate_start` | Gate 判定开始（含 check） |
| `gate_end` | Gate 判定结束（含 verdict, duration_ms, detail） |
| `resolve` | 状态解析（含 action_ok, gate_verdict, next_unit） |
| `end` | 步骤结束（含 total_ms） |

### 完整执行轨迹 (trace.json)

```json
{
  "workflow": "daily-article",
  "started_at": "2026-09-04T10:30:00",
  "finished_at": "2026-09-04T10:45:00",
  "status": "passed",
  "total_steps": 7,
  "units": [
    {
      "ts": "2026-09-04T10:30:45.123",
      "event": "start",
      "unit": "step1"
    },
    {
      "ts": "2026-09-04T10:30:46.791",
      "event": "end",
      "unit": "step1",
      "total_ms": 1668
    }
  ]
}
```

### ExecRecord 增强

每个执行记录包含：

```python
{
  "unit_id": "step1",
  "action_ok": true,
  "action_output": "...",
  "gate": "PASS",
  "status": "next->step2",
  "started_at": 1725432645.123,      # 时间戳
  "finished_at": 1725432646.791,
  "duration_ms": 1668,               # 耗时毫秒
  "retry_count": 0,                  # 重试次数
  "gate_detail": "",                 # Gate 判定详情
  "next_unit": "step2"               # 下一步
}
```

## 模板渲染

Action 和 Gate 中支持 `{{ variable }}` 模板语法：

```yaml
action:
  command: "python3 scripts/fetch.py --date {{ today }}"
```

支持嵌套：`{{ context.key }}`

## Skill/Gate 注册

### 在 Python 中注册

```python
from workflow_engine import SKILL_REGISTRY, GATE_REGISTRY

@SKILL_REGISTRY.register
def my_skill(context, workspace):
    # context: 运行时上下文
    # workspace: 工作目录
    return "output"

@GATE_REGISTRY.register
def my_gate(context, workspace):
    return True  # True=PASS, False=FAIL
```

### 在 workflow.yaml 中定义

```yaml
skills:
  fetch_data:
    command: "python3 scripts/fetch.py"
  process:
    python: "scripts.process.run"

gates:
  check_data:
    command: "test -f data.json"
  validate:
    python: "scripts.validate.check"
```

## CLI 命令

```bash
# 执行工作流
python3 scripts/workflow_engine.py run workflows/daily-article \
  --var today=20260904 \
  --max-steps 50

# 查看工作流结构
python3 scripts/workflow_engine.py show workflows/daily-article

# 运行测试
python3 scripts/workflow_engine.py test workflows/daily-article
```

## 实际应用：daily-article

### 流程

```
step1: 选源 → gate1: 检查选源结果
  ↓
step2: 抓取 → gate2: 检查素材目录
  ↓
step3: 写文章 → gate3: 检查文章质量
  ↓
step4: 配图 → gate4: 检查图片质量
  ↓
step5: 预览 → gate5: 检查 preview.html
  ↓
step6: 发布 → gate6: 检查草稿数量
  ↓
step7: 终检 → gate7: 汇总质量检查
  ↓
goal: 双账号分量 + 终检通过
```

### 失败策略

| 步骤 | on_fail | 耗尽策略 |
|------|---------|----------|
| step1 | retry x3 | abort |
| step2 | retry x2 | ai 判断 |
| step3 | retry x3 | backtrack → step2 |
| step4 | retry x3 | repair (comfyui生图) |
| step5 | retry x3 | backtrack → step4 |
| step6 | retry x2 | abort |
| step7 | retry x2 | ai 判断 |

### 运行示例

```bash
# 正常运行
python3 scripts/daily_workflow.py --articles 5

# 从 step4 重跑
python3 scripts/daily_workflow.py --retry-from step4 --run-dir runs/daily-20260904

# 恢复中断的运行
python3 scripts/daily_workflow.py --resume --run-dir runs/daily-20260904
```

## 设计原则

1. **Engine 唯一流程控制**：所有状态变更由 Engine 统一管理
2. **确定性 Gate**：尽量用命令/函数判定，减少 LLM 依赖
3. **会话持久化**：session_id 存入 state.json，崩溃可恢复
4. **检查点快照**：每次执行前保存 context + workspace，支持回溯
5. **失败有兜底**：retry → repair → backtrack → ai → abort，层层递进

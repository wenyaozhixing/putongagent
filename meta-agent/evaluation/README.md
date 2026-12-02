# Evaluation

保存 Meta-Agent 的 Benchmark 与评估结果。

## 什么时候需要

**只有可量化的改动才需要 Benchmark。** 判定由 Agent 在 Plan 第 6 项声明、人工批准时确认；判不准就算不可量化。

```text
可量化   → 先冻结 Benchmark、记录 Baseline，改动后用同一 Benchmark 复测
不可量化 → 跳过，在 Plan 里写明理由
```

meta-agent 的产出主要是资产和 Workspace，大部分**可机械判定**，所以这里的 Evaluator 以确定性检查为主、语义评审为辅——和下游创作类 Agent（画质打分）正好相反。

## 目录结构

```text
evaluation/
├── README.md
├── _template/
│   └── benchmark.yaml          # 复制它来建新 Benchmark
└── <benchmark-name>/
    ├── benchmark.yaml          # Meta-Agent 的资产定义（先冻结再用）
    ├── result-baseline.yaml    # 改动前
    └── result-candidate.yaml   # 改动后（含 comparison）
```

## benchmark.yaml

```yaml
name: asset-integrity
version: 1
frozen: true            # 凡被用于版本比较的必须是 true
description: 一句话说明测什么

evaluator:
  type: deterministic | semantic | mixed
  script: evaluation/<name>/check.py     # 输出单行 JSON，见下
  model: <semantic 时的评审模型>
  weights: {<维度>: <权重>}               # semantic / mixed 时必填
  note: 噪声说明（重复打分波动多少）

tasks:
  - id: <任务 id>
    weight: 1
    check: <确定性检查名，见下表>
    # 或 prompt + seed（需要真实产出的任务）

promotion:
  minDelta: <均分至少提升>
  minScore: <绝对下限>
  maxAllowedTaskRegression: <单项最多退多少>
  requireNoDeterministicFailure: true
```

Evaluator 脚本约定：单行 JSON

```json
{"style": 0, "content": 0, "quality": 0, "score": 0}
```

## 可用检查（确定性，优先用这些）

| 检查 | 判定 |
|---|---|
| `agent-workspace-valid` | 有 `agent.md`、`.agent/manifest.yaml` 有非空 `name`、Git 仓库存在 |
| `workflow-valid` | `workflows/*/workflow.yaml`：`name` 非空、unit ≥ 1、unit id 唯一、所有跳转目标存在 |
| `skill-frontmatter` | `skills/*/SKILL.md` 的 frontmatter 可解析，含 `name` / `version` / `description` |
| `skill-version-semver` | 每个 Skill 的 `version` 是 `MAJOR.MINOR.PATCH` |
| `capability-map-consistency` | `agent.md` 能力地图列出的 Skill 都存在，`skills/` 下的都被列出 |

语义评审只用于没有确定答案的质量判断，例如一份 `SKILL.md` 按
`skills/_spec/QUALITY_CHECKLIST.md` 十维打分。

## result-baseline.yaml / result-candidate.yaml

```yaml
revision: <git rev-parse --short HEAD 或 working-tree(未提交)>
benchmark: <name>@<version>
method: 一句话说明怎么跑出来的
date: YYYY-MM-DD
avg_score: <number>
tasks:
  - id: <任务 id>
    output: <产物>
    score: <number>
dimension_avg: {<维度>: <number>}     # 语义评审时才有
```

candidate 额外记录比较结果：

```yaml
comparison:
  delta: <candidate - baseline>
  per_task_delta: {<id>: <number>}
  stability_recheck: <语义评审才有：重复打分，证明改进大于噪声>
  regression: <有/无，具体项>
  verdict: improved | regressed | inconclusive
```

## 冻结与判定

```text
Benchmark 一旦 frozen，本次进化内不得再改；改了作废重来
Evaluator 对 baseline / candidate 必须完全一致
```

Promotion 至少要求：

```text
candidate 均分 > baseline 均分，且 Δ ≥ minDelta
无单任务回归超过 maxAllowedTaskRegression
无确定性检查失败
```

关键回归一律阻止“成功”结论，不允许用总均分掩盖单项失败。判断细节见 `skills/evaluate/SKILL.md`。

## 噪声

语义评审器有波动（实测约 ±3 分）。用固定 seed、`temperature=0`、重复打分控制；**改进幅度必须显著大于噪声才作数**，否则结论写 `inconclusive`，不能写成 improved。

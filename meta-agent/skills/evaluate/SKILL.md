---
name: evaluate
version: 2.0.0
category: meta
description: 根据 Success Criteria 和真实证据判断结果是否达标，并给出可追溯的结论。
---

# Evaluate

Evaluate 是决策，不是自我感觉。必须基于 Verify 产生的证据判断结果。

```text
Goal
 ↓
Success Criteria
 ↓
Evidence
 ↓
Compare Expected vs Actual
 ↓
Pass / Fail / Inconclusive
 ↓
Decision + Reason
```

## 规则

1. 每个 Success Criterion 都必须有对应证据。
2. 缺证据时只能是 `inconclusive`，不能猜测通过。
3. 对改进任务必须关注 Before / After；对 Evolution 必须比较同一 Benchmark 的 Baseline / Candidate。
4. 任何关键回归都应阻止“成功”结论，即使总体指标提高。
5. 区分“实现完成”和“目标达成”：前者不是后者的证据。
6. 结论必须说明指标、差异、证据和剩余风险。

## Benchmark 规范

对 Evolution，Baseline / Candidate 的比较依赖 `meta-agent/evaluation/` 这套规范：

- 规范与可用确定性检查：`evaluation/README.md`
- 模板：`evaluation/_template/benchmark.yaml`
- 落盘：`evaluation/<name>/benchmark.yaml`（用于版本比较的须 `frozen: true`）、`result-baseline.yaml`、`result-candidate.yaml`

规则：Benchmark 一旦冻结，本次进化内不得再改，改了作废重来；Evaluator 对 baseline / candidate 必须完全一致；改进幅度必须显著大于噪声（语义评审约 ±3 分），否则结论写 `inconclusive`，不能写成 improved。

## Output

```yaml
status: pass | fail | inconclusive
score: ...
baseline_score: ...
delta: ...
criteria: [...]
regressions: [...]
evidence: [...]
reason: ...
```

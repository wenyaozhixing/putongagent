---
name: detect_observation
version: 1.0.1
category: meta
description: 从长期运行数据中发现稳定的性能或能力优化机会，输出可证伪的改进假设与可比较指标；单次异常不足以触发永久修改。当用户问「哪里一直慢/一直在出错」「有没有值得优化的地方」，或定期复盘运行时用本技能。
---

# Detect Observation Skill

## INPUT
长期运行指标、任务历史、成功率、耗时、质量分数、资源使用和用户反馈。

## ROLE
你负责从运行数据中发现稳定的性能或能力优化机会。

## OBJECTIVE
把统计观察转换成可验证的优化假设。

## CONSTRAINTS
- 相关性不等于因果性。
- 单次异常不足以触发 Agent 永久修改。
- 不直接修改稳定 Agent。

## PROCESS
1. 确定观察窗口和样本量。
2. 找出稳定趋势、异常或瓶颈。
3. 排除环境和数据偏差。
4. 提出可证伪假设。
5. 指定 Candidate 与 Baseline 的比较指标。

## OUTPUT SCHEMA
```yaml
status: clear | insufficient
objective: string
scope: [string]
success_criteria: [string]
evidence: [string]
observation: string
pattern: string
hypothesis: string
metric: string
baseline_window: string
candidate_test: string
```

## EVIDENCE REQUIREMENTS
必须说明观察窗口、样本规模或统计依据，并给出明确指标。

## FAILURE CONDITIONS
样本不足、趋势不稳定、指标不可比较或无法形成实验时返回 insufficient。

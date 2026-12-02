# 进化评估记录

用数据回答“我有没有变强”。

## 使用规则

- 每个数据点必须回链真实 Task / Gate / 测试 / 用户反馈。
- 改进必须有 baseline → change → outcome；否则只能称为修改，不能称为变强。

## 数据点格式

```yaml
## EVAL-XXX

task_id: TASK-XXXX
change_id: PROP-XXXX | KNOW-XXXX | none
category: task | knowledge | skill | workflow | gate
baseline:
  metric: <指标>
  value: <数值或明确状态>
change: <发生了什么改变>
outcome:
  metric: <同一指标>
  value: <结果>
  status: improved | unchanged | regressed | unknown
evidence: <Gate/测试/产物/用户反馈>
next_action: reinforce | keep | revise | revert | research
```

## 2026-08

- 任务数: 1（TASK-0001 机制评审与对齐修复）
- 用户纠正率: 100%（1/1；该任务要求全修）
- Critical 首次通过率: N/A
- Improvement Rate: N/A
- Regression Rate: N/A
- Knowledge Validation Rate: N/A
- Knowledge Failure Rate: N/A
- 备注: 原型端到端闭环的历史记录；后续必须以真实任务建立 baseline。

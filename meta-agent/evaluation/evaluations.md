# 进化评估记录

用数据回答“我有没有变强”。

```yaml
## EVAL-XXX

task_id: TASK-XXXX
change_id: PROP-XXXX | KNOW-XXXX | none
category: task | knowledge | skill | workflow | gate
baseline:
  metric: <指标>
  value: <值>
change: <发生了什么改变>
outcome:
  metric: <同一指标>
  value: <结果>
  status: improved | unchanged | regressed | unknown
evidence: <Gate/测试/产物/用户反馈>
next_action: reinforce | keep | revise | revert | research
```

所有结论必须回链真实任务和证据；没有 baseline / outcome 不能称为 improvement。

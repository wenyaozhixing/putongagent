# 学习证据（Learning Evidence）

这里记录“知识被使用后是否真的有效”。

## 核心原则

> 知识被写入 Wiki ≠ Agent 学会了；只有经过任务应用并观察 outcome，知识才获得有效性证据。

## 条目格式

```yaml
## LEARN-XXX
knowledge_id: <Knowledge 标识>
task_id: <TASK 编号>
trigger: self-learn | user-correction | audit
claim: <被应用的知识断言>
application: <本次任务如何使用>
baseline: <基线>
outcome:
  status: success | partial | failure | unknown
  evidence: <任务产物/Gate/测试/用户反馈>
correction: <如果失败，实际应如何修正>
confidence_delta: + | 0 | -
next_action: reinforce | revalidate | revise | deprecate | research
```

## 证据规则

1. 必须关联真实 TASK。
2. `unknown` 不得计入“知识有效”统计。
3. 同一知识连续失败时降低 confidence，并触发 revalidate / revise。
4. 新知识首次使用只能视为 candidate；经过有效验证后才能进入 validated。
5. 记录与任务上下文有关的适用条件。

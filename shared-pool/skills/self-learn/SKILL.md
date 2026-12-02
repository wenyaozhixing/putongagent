---
name: self-learn
version: 2.2.0
category: meta
description: 从真实任务中发现知识缺口，验证新知识，并将可复用结论沉淀为可靠 Knowledge 或 Skill。
---

# Self-Learn

Self-Learn 的目标不是“记住发生过什么”，而是把经过验证的经验转化为未来可复用的能力。

```text
Experience / Failure
 ↓
Knowledge Gap
 ↓
Local Knowledge First
 ↓
Research / Experiment
 ↓
Evidence Validation
 ↓
Apply to Real Task
 ↓
Reusable Learning
 ├─ Knowledge
 ├─ Skill
 └─ Workflow Rule
```

## 学习边界

只处理真实存在的 Knowledge Gap。若根因是 Workflow、Gate、Runtime 或执行错误，不要把流程问题伪装成知识问题。

## 学习规则

1. 本地知识优先；需要外部信息时验证来源和时效性。
2. 新知识先视为 `candidate`，不能因为模型认为正确就直接升级为可靠知识。
3. 尽可能通过真实任务、测试、交叉来源或可重复实验验证。
4. 学习结论必须记录证据、适用范围和已知限制。
5. 只有具有重复使用价值的结论才进入长期 Knowledge / Skill / Workflow；一次性事实保留在 Experience。
6. 新学习不能覆盖与现有知识冲突的内容而不记录冲突。
7. 验证失败时记录失败证据，不强行沉淀为知识。

## 沉淀判断

- **Knowledge**：稳定事实、原则、领域知识。
- **Skill**：可重复执行的方法、步骤、判断规则。
- **Workflow Rule**：影响任务顺序、分支、Gate 或重试策略的流程规律。
- **Experience**：尚未证明具有普适性的具体事件。

## 输出

```text
Gap
Evidence
Validated Learning
Scope / Limits
Reusable As Asset
```

规则：学习必须改变未来的可用知识或能力，而不是只增加一条漂亮的总结；没有证据就保持 candidate。

不要把 Agent 自评当成知识有效性的唯一证据。

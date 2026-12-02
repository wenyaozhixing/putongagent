---
name: experience-log
version: 2.0.0
category: meta
description: 记录任务结果、失败原因与可迁移经验，并从重复出现的成功中提炼可证伪的改进假设。
---

# Experience Log

任务结束、用户纠正或重要失败后记录 Experience。

每条经验至少包含：

```text
问题
原因
解决
预防
证据 / Task
```

经验是事实记录，不等于 Knowledge。先记录，再由 Knowledge 流程判断是否值得沉淀。

## 提炼改进假设

记录之外，定期回看经验，从**重复出现**的成功中提炼可验证的模式：

```text
汇总相似案例
 ↓
提取共同做法与适用条件
 ↓
与当前 Agent 做法比较
 ↓
形成可证伪的改进假设
 ↓
交给 self-improve 验证
```

规则：

- 成功一次不等于规律成立；样本不足或模式不稳定时标记 `insufficient`。
- 必须保留经验的来源和适用条件，不把经验直接当规则。
- 假设必须可被真实证据推翻，并说明预期改进。
- 不直接修改稳定 Agent；提炼产物交给 self-improve 走批准流程。

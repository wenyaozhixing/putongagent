# Evolution

保存 Meta-Agent 的进化记录。

V1-A 默认以一次 Git commit 作为进化记录：Plan、改动和验证在对话中完成，Commit message 说明 trigger / problem / changes / verify。

本目录用于可选的详细记录。需要展开时，推荐结构：

```text
EVO-XXXX/
├── goal.md      # 目标、成功标准、能力缺口诊断、影响范围
├── plan.md      # 改动清单、风险、回滚方式
├── verify.md    # 验证证据
└── result.md    # 结论 + Benchmark 对比表（可量化时）
```

Benchmark 定义与 baseline / candidate 的原始结果存在 `evaluation/`，不放这里；本目录只放叙事记录。

---
name: build
version: 2.0.0
category: meta
description: 严格按照 Plan 修改或创建 Agent 资产，不扩大范围，并保持资产可验证、可回滚。
---

# Build

Build 只负责实现已经批准的 Plan，不重新诊断、不自行扩大目标。

```text
Plan
 ↓
Inspect Existing Assets
 ↓
Apply Minimal Changes
 ↓
Check Change Scope
 ↓
Produce Candidate
```

## 规则

1. **Plan 是修改边界。** 只能修改 Plan 声明的目标资产；发现需要额外资产时停止并返回 Plan。
2. 优先修改现有资产；只有明确需要时才创建新 Skill / Knowledge / Workflow。
3. 不顺手重构、不格式化无关文件、不修改未声明的行为。
4. 保持 Agent 资产结构、引用和格式有效。
5. 修改必须可回滚；不要覆盖或删除无法恢复的原始资产。
6. 完成后报告实际修改的文件、创建/删除的资产，以及与 Plan 的偏差。
7. **完成 Build 不等于成功。** 不得声称能力已经提升；由 Verify / Evaluation 判定。

## Output

```yaml
status: changed | unchanged | blocked
changed_assets: [...]
created_assets: [...]
deleted_assets: [...]
plan_deviations: [...]
notes: ...
```

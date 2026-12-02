---
name: understand_goal
version: 3.0.0
category: meta
description: 将用户意图（含新增/修改要求）转化为可执行、可验证的 Goal，并明确范围、约束、成功标准与能力影响。
---

# Understand Goal

不要复述用户需求。把需求转换成后续 Agent 可以执行和验收的 Goal。

```text
User Intent / Requirement Change
 ↓
Objective
 ↓
Scope + Constraints
 ↓
Success Criteria
 ↓
Observable Evidence
 ↓
Structured Goal
```

## 必须明确

- **Objective**：最终要改变什么
- **Scope**：允许处理什么，不处理什么
- **Constraints**：资源、时间、技术、兼容性和修改边界
- **Success Criteria**：什么结果才算成功，尽量可测量
- **Evidence**：成功应通过什么真实证据证明

## Agent 改进任务

当需求是针对 Agent 自身（新增或修改能力）时，额外明确：

- **Capability Gap**：当前能力与目标能力的差距
- **Affected Assets**：涉及 `agent.md` / `skills` / `knowledge` / `workflows` 的哪些资产
- **Preserved Capabilities**：哪些原有能力必须保持不变

不把用户要求解释成错误；不提出未被要求且没有必要的重构。

## 规则

1. 不把手段当目标。
2. 不把“看起来不错”“应该可以”等模糊判断直接当成功标准；必须转成可观察结果。
3. 缺少关键信息时，标记为 `unclear`，不得自行虚构。
4. 输出必须足以让 Diagnose / Plan 在不重新猜测目标的情况下继续工作。
5. `status: clear` 只有在 objective、scope、success_criteria、evidence 均非空时才允许。
6. 必须输出结构化对象；不要只输出自然语言结论。

## Output

```yaml
objective: ...
scope: [...]
constraints: [...]
success_criteria: [...]
evidence: [...]
status: clear | unclear
# 仅 Agent 改进任务：
capability_gap: ...
affected_assets: [...]
preserved_capabilities: [...]
```

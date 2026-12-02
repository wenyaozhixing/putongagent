---
name: plan
version: 2.2.1
category: meta
description: 将 Goal 和根因诊断转化为最小、可执行、可验证的 Agent 修改计划。
---

# Plan

Plan 不是任务清单，而是一个可验证的改变假设：**改什么、为什么改、预期改善什么、如何证明。**

```text
Goal + Diagnosis
 ↓
Change Hypothesis
 ↓
Affected Assets
 ↓
Minimal Changes
 ↓
Risks / Regressions
 ↓
Verification Method
 ↓
Plan
```

## 每个 Change 必须说明

- `type`：agent | skill | knowledge | workflow
- `target`：资产相对于对应目录的名称；不要重复写 `skills/`、`knowledge/`、`workflows/` 前缀。`agent` 类型固定为 `agent.md`
- `action`：create | modify | retire
- `reason`：为什么需要改变
- `expected_improvement`：预期改善什么
- `verification`：如何证明改变有效

## 规则

1. 只解决已诊断的问题，不顺手重构。
2. 遵循最小修改原则：能修改现有资产就不要新增，能新增 Skill 就不要改 Workflow。
3. 明确允许修改的资产；Build 不得越过此边界。
4. 每个修改必须对应至少一个成功标准和验证证据。
5. 明确风险和可能回归；没有验证方法的修改不得进入 Build。
6. Evolution 中必须形成可比较的 Candidate；不得把“完成修改”当成“能力提升”。
7. `steps` 描述实施顺序；`steps[].changes` 必须是完整的 Change 对象数组，不使用数字索引。
8. `risks` 与 `rollback` 属于整个 Plan，不要重复塞进每个 Change。
9. **身份本身也是资产**：当 Goal 涉及本 Agent 的定位／领域／身份——包括新建后「把自己建设成 X 领域 Agent」——`changes` 必须包含一条 `type: agent / target: agent.md`，把 Identity 从继承来的通用写法改成该领域写法。只改 Identity 段，保留 Self-Evolution 段与其余结构。Goal 与身份无关时不要无脑加这条。

## Output

```yaml
steps:
  - id: step-1
    description: ...
    workflow: self-evolve
    changes:
      - type: skill
        target: video-editing
        action: create
        reason: ...
        expected_improvement: ...
        verification: ...
changes:
  - type: skill
    target: video-editing
    action: create | modify | retire
    reason: ...
    expected_improvement: ...
    verification: ...
benchmark: ...
risks: [...]
rollback: ...
```

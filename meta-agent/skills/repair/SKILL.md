---
name: repair
version: 1.0.0
category: meta
description: 在根因已确认且方案仍然有效时，以最小变更修复 Candidate，并重新验证。
---

# Repair

Repair 不是重新开发，也不是重新规划。

```text
Confirmed Cause
 ↓
Minimal Fix
 ↓
Scope Check
 ↓
Verify
 ↓
Re-evaluate
```

## 规则

1. 只修复已确认的失败原因。
2. 不改变当前 Goal、Success Criteria、Benchmark 或核心 Plan，除非证据证明它们本身有问题；这种情况应返回 `re_plan`。
3. 优先修改当前 Candidate，保持同一次 Attempt 的身份和上下文。
4. 不做顺手重构、无关优化或范围外修改。
5. 修复后必须重新执行 Verify 和 Evaluation；修复成功不能由 Agent 自报。
6. 如果修复引入新的问题、超出 Plan 范围，或原因并未被证据支持，应停止并返回 `re_plan` 或 `inconclusive`。

## 输出

```text
修改了什么
为什么这是最小修复
验证什么
```

必须能够从 Failure Evidence → Root Cause → Repair → Verification 完整追溯。

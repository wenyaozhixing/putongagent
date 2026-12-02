# Skill 标准模板 v1.0

从本模板开始创建新的 Skill。按需裁剪，核心结构保持一致。

## 使用方式

```text
L1: SKILL.md
L2: SKILL.md + rules.md + checklist.md
L3: 增加 framework / patterns / examples / references
L4: 多文件、多知识、多模式、多子 Skill
```

## 标准结构

```markdown
---
name: <技能名>
version: 1.0.0
category: <category>
level: L1|L2|L3|L4
description: <一句话描述>
inputs:
  - <输入>
outputs:
  - <输出>
dependencies:
  - <依赖>
next_skills:
  - <后继技能>
---

# Skill: <技能名>

## 1. Purpose
## 2. Scope
## 3. When to Use
## 4. Inputs
## 5. Outputs
## 6. Core Principles
## 7. Knowledge
## 8. Thinking Framework
## 9. Process
## 10. Decision Rules
## 11. Information State
## 12. Constraints
## 13. Patterns
## 14. Anti-Patterns
## 15. Edge Cases
## 16. Quality Criteria
## 17. Checklist
## 18. Examples
## 19. Failure Handling
## 20. Collaboration
## 21. Evolution
```

每个 Skill 必须明确：负责什么、不负责什么、输入、输出、执行过程、判断规则、约束和验收标准。

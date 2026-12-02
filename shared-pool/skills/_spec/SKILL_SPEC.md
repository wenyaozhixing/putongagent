# Agent Skill 编写规范 v1.0

## 版本信息

- 版本: 1.0.0
- 更新: 2026-08-26
- 适用: Meta-Agent 创建、评审和进化 Skill

## 什么是 Skill

Skill 不是知识文章，而是让 Agent 在特定任务上稳定地产生专业结果的一套可执行方法论。

```text
Skill = Knowledge + Reasoning + Procedure + Decision + Constraint + Evaluation
```

## 核心要求

1. 可执行：明确 Agent 应如何完成任务。
2. 有边界：明确负责与不负责。
3. 有输入：定义 Required / Optional / Derived。
4. 有输出：定义稳定的输出结构。
5. 有判断：使用 IF → THEN → ELSE 处理不同情况。
6. 有约束：区分 Hard / Soft / Preferences。
7. 有验证：定义结果是否达标的标准。
8. 可跑：正文里的命令与数据路径必须是**池根绝对路径**（`<池根>/skills/<name>/scripts/…`）。池技能没有副本在工作区里，写成 `node skills/<name>/scripts/x.mjs`、`node scripts/x.mjs` 这类相对路径，照抄必报 `MODULE_NOT_FOUND`——一次失败加一次改正 = 两次无效往返（2026-11-12 实测 `peer-collab` / `dispatch-agent` / `code-index`）。

## 复杂度

- L1：仅 `SKILL.md`
- L2：`SKILL.md` + `rules.md` + `checklist.md`
- L3：增加 framework / patterns / examples / references
- L4：多文件、多知识、多模式、多子 Skill

## 十维质量标准

Scope、Input、Reasoning、Process、Decision、Rules、Examples、Output、Evaluation、Collaboration，至少 8/10 达标。

## Skill 开发流程

```text
确定 Skill
→ Scope
→ Input / Output
→ 知识
→ Thinking Framework
→ Decision Rules
→ Patterns / Anti-patterns
→ Examples
→ Quality Criteria
→ Collaboration
→ 测试
→ 修复
→ 版本化
```

## 信息状态

对关键输入区分：

```yaml
source: explicit | inferred | unknown
confidence: high | medium | low
```

## Meta-Agent 使用原则

创建或修改 Skill 时，优先遵守本规范；规范本身属于 Meta-Agent 的内部能力资产，不属于平台共享 Skill。

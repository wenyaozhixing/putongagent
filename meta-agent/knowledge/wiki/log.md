# Knowledge Log

## 2026-08-26 二元分工机制沉淀
- 从历史工作流沉淀核心运行模式为 concepts/agent-executes-script-judges.md
- 核心机制：Agent 负责执行与方法论，脚本/Gate 负责逐步验收；不达标同会话修复并重查。

## 2026-08-26 机制评审与二元分工对齐
- 完成执行入口、配置单一来源、会话续接、Experience/Evaluation 记录等机制修复。

## 2026-08-27 Pi Runtime 知识入库
- 入库 Pi Runtime 架构与集成分析。

## 2026-08-27 TypeScript Workflow 实现
- 完成 TypeScript Workflow 原型与 Pi SDK 集成探索。

## 2026-10-31 Workflow 机制升到 spec 3（2 动作 × 4 判定）
- 工作流写法统一为 `spec: 3`：动作只有 run/skill，判定只有 exit/ai/panel/human；写错键、skill 缺 outputs、检查名不存在均在加载期报错。
- 平台自带 `platform check|commit|rollback`，检查项 7 个；判据库内置 7 条，可在 `<agent>/criteria/*.yaml` 扩展。
- 提交 ⊆ 写集、历史只追加、定义改动即作废、失败即回退由引擎负责；写集由 `writeset: human|panel` 决定。
- 旧方言（无 spec）继续支持但只读兼容；`skills/workflow-ops` 升到 3.0.0，附迁移映射表。

---

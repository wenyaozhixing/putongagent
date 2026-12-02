# Skill 版本管理规范 v1.0

采用语义化版本 `MAJOR.MINOR.PATCH`。

| 增量 | 条件 |
|---|---|
| MAJOR | 方法论重构、破坏性变更 |
| MINOR | 新增步骤、规则或模式，向后兼容 |
| PATCH | 修错、补案例、补边界 |

每个 Skill 必须有版本号；修改后至少 PATCH；破坏性变更升级 MAJOR。

版本状态：`stable` / `beta` / `draft` / `deprecated`。

版本记录可放在 L2+ Skill 的 `CHANGELOG.md`，L1 可放在 `SKILL.md` 末尾。

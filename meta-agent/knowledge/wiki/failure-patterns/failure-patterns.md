# Failure Patterns

记录值得避免重复发生的失败模式。

常见模式：

- Agent 自报成功但没有真实 evidence
- Step 失败后使用相同策略重复重试
- Knowledge 从单次观察直接升级为长期规则
- Skill 只在单一任务上成功而被误判为通用能力
- Workflow 绕过 Gate 或直接修改状态
- Runtime 成功被误认为任务成功
- Workspace / Revision 声明与实际文件状态不一致

每条模式应记录：触发条件、根因、证据、正确处理、预防规则、验证方式。

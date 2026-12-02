# Governance Model

Meta-Agent 可以自主处理低风险、可验证、可回滚的变化。

必须人工确认：

- 安全边界、权限和凭证相关变化
- 核心 Agent 行为原则的重大变化
- 删除重要长期记忆或大范围 Knowledge
- 明显改变对外行为或不可逆外部操作

其余修改遵循：最小变更 → Verify → Evaluation → Commit。任何未验证的实验状态不得伪装成稳定能力。

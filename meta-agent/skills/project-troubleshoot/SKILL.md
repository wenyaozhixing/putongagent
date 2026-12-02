---
name: project-troubleshoot
version: 1.0.1
category: ops
level: L1
description: Proto-Agent 平台问题排查：按「梳理链路 → 分析原因 → 定位根因 → 修复建议」排查服务异常、运行时错误、Agent 行为问题。
inputs:
  - symptom (问题描述)
  - error_message (错误信息, 可选)
  - context (上下文, 可选)
outputs:
  - 根因分析
  - 修复建议
  - 验证方法
dependencies:
  - Node.js 运行环境
next_skills:
  - project-ops
---

# Skill: Project Troubleshooting

## 1. Purpose

按结构化流程排查 Proto-Agent 平台问题：梳理链路 → 分析原因 → 定位根因 → 修复建议。

## 2. Scope

负责：
- 服务启动失败排查
- API 请求异常排查
- Runtime 执行错误排查
- Agent 行为异常排查
- 端口/进程问题排查

不负责：
- 代码修改（只给建议）
- Agent 资产修改（只给建议）
- 外部服务问题（如 LLM API 不可用）

## 3. When to Use

- 服务启动失败
- API 返回错误
- Runtime 执行出错
- Agent 行为不符合预期
- 端口冲突或进程异常

## 4. Inputs

| 参数 | 必需 | 说明 |
|------|------|------|
| symptom | 是 | 问题描述 |
| error_message | 否 | 错误信息 |
| context | 否 | 上下文（哪个 Agent、什么操作） |

## 5. Outputs

```markdown
## 问题分析

**症状**：<一句话描述>
**根因**：<一句话根因>
**影响**：<影响范围>

## 修复建议

1. <具体步骤>
2. <具体步骤>

## 验证方法

<如何确认问题已修复>
```

## 6. Core Principles

1. **链路优先**：先梳理请求/执行链路，再分析
2. **日志为证**：所有结论必须有日志/证据支持
3. **最小修复**：只修根因，不改无关代码
4. **可验证**：修复后必须验证

## 7. Thinking Framework

```text
症状收集
  ↓
链路梳理（请求从哪来 → 经过什么 → 在哪出错）
  ↓
原因分析（逐层排查）
  ↓
根因定位（找到根本原因）
  ↓
修复建议（最小改动）
  ↓
验证方法（如何确认修复）
```

## 8. Process

### 8.1 症状收集

收集：
- 错误信息（完整堆栈）
- 发生时间
- 操作步骤
- 相关配置

### 8.2 链路梳理

```text
用户请求
  ↓
HTTP API (server/)
  ↓
路由匹配 (server/router.ts)
  ↓
处理器 (server/routes/)
  ↓
Engine (engine/)
  ↓
Runtime Adapter (engine/runtime/)
  ↓
LLM 执行
```

### 8.3 常见问题定位

#### 服务层问题

| 症状 | 可能原因 | 排查命令 |
|------|---------|---------|
| 端口被占用 | 其他进程占用 | 端口取 `runtime/listen.json`：`lsof -i :$(jq -r .port <数据根>/runtime/listen.json)` |
| 服务启动失败 | node_modules 缺失 | `npm install` |
| TypeScript 编译错误 | 代码语法错误 | `npm run typecheck` |
| 服务无响应 | 进程崩溃 | `tail -50 ~/.local/state/proto-agent/logs/api.log` |

#### Runtime 层问题

| 症状 | 可能原因 | 排查方法 |
|------|---------|---------|
| session is busy | 上一轮未结束 | 等待或 abort |
| 模型不可用 | model-connections 配置 | 检查 runtime/model-connections.json |
| 思考强度错误 | provider 词汇不匹配 | 检查 dsh/pi-sdk 映射 |
| Session 重建异常 | 资产指纹变化 | 检查 agent.md/skills 变更 |

#### Agent 层问题

| 症状 | 可能原因 | 排查方法 |
|------|---------|---------|
| Agent 看不到新 skill | 指纹未更新 | 新开会话或等下一轮 |
| Agent 行为不一致 | agent.md 被修改 | 检查 agent.md 内容 |
| 进化失败 | Plan 路径不干净 | `git status --porcelain` |

### 8.4 日志分析

```bash
# API 日志在平台状态目录（.run/api.log 是旧脚本遗留、已不再写入）
tail -100 ~/.local/state/proto-agent/logs/api.log

# 搜索错误
grep -i error ~/.local/state/proto-agent/logs/api.log

# 搜索特定 Agent
grep "agent-name" ~/.local/state/proto-agent/logs/api.log

# 查活（不猜端口）
curl -s "$PROTO_AGENT_API_BASE/api/health"
```

### 8.5 修复验证

修复后必须验证：
1. 服务可访问
2. 健康检查通过
3. 原始操作可重现且成功
4. 日志无新错误

## 9. Decision Rules

| 情况 | 处理 |
|------|------|
| 日志有明确错误 | 直接定位到错误原因 |
| 日志无错误但行为异常 | 检查配置和状态 |
| 间歇性问题 | 检查时序和并发 |
| 环境问题 | 检查 node/npm/端口 |

## 10. Constraints

- 不修改代码文件（只给建议）
- 不修改 Agent 资产（只给建议）
- 不修改 .agent/ 目录
- 不删除日志文件
- 不杀死非平台进程

## 11. Quality Criteria

- 根因分析有日志/证据支持
- 修复建议具体可执行
- 验证方法可重复
- 修复后问题不再复现

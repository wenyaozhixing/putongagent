# Platform Architecture Overview

> 置信度：高 | 来源：CLAUDE.md + docs/整体设计.md + 代码分析 | 最后更新：2026-09

## 一句话

Proto-Agent 是一个可自进化的多 Agent 平台，核心理念是 **Agent = 一个 Workspace 目录**。平台提供执行设施（Agent 管理 / Runtime / Workflow Engine / Knowledge / Session / Git），不替 Agent 编排任务。

## 分层架构

```text
User → HTTP API / UI（端口由 listen.json 决定；源码检出缺省 8091，Vite dev 8092）
         │
    ┌────┼────┐
    ▼    ▼    ▼
Agent  Session  Asset (Skill/Workflow/Knowledge)
管理         执行
    │         │
    ▼         ▼
Filesystem  Runtime Adapter → LLM (Pi/DSH/OpenCode/Codex/Claude)
+ Git
```

## 核心目录结构

```text
proto-agent/
├── engine/           # 平台核心代码
│   ├── agent/        # Agent 管理（Repository, Workspace 判断）
│   ├── session/      # 会话管理（平台侧唯一事实来源）
│   ├── runtime/      # Runtime Adapter（统一接口，不统一 Runtime）
│   ├── workflow/     # Workflow Engine（Unit = Action + Gate）
│   ├── knowledge/    # Knowledge Store（纯文件，无索引）
│   ├── storage/      # 文件存储
│   └── model-connections/ # 模型连接管理
├── server/           # HTTP API 服务
├── ui/               # Web UI（Vite dev server）
├── meta-agent/       # 元 Agent（仓库根目录，不是 agents/ 下）
├── agents/           # 用户创建的 Agent
├── runtime/          # Runtime 二进制和配置
├── scripts/          # 启停脚本
├── tests/            # 测试（vitest）
└── docs/             # 设计文档
```

## 关键路径规则

| 路径 | 说明 |
|------|------|
| `proto-agent/meta-agent/` | 元 Agent（平台仓库 track） |
| `proto-agent/agents/<name>/` | 用户创建的 Agent（各自独立 git） |
| `engine/agent/repository.ts` | meta-agent 解析为 `dirname(agentsRoot)/meta-agent` |
| `runtime/model-connections.json` | 平台级模型连接配置 |
| `$XDG_RUNTIME_DIR/proto-agent/api.pid` | API 进程 PID（不是仓库里的 `.run/`） |
| `~/.local/state/proto-agent/logs/api.log` | API 日志，5MB 轮转 |

## 分层边界

| 层 | 路径 | 说明 |
|---|---|---|
| 平台代码 | `engine/` `server/` `ui/` `docs/` `tests/` | 平台仓库自有 git |
| 平台的元 Agent | `meta-agent/`（仓库根目录） | 被平台仓库 track |
| 用户 Agent | `agents/<name>/` | 各自独立 git，被 `.gitignore` 排除 |

**关键约束**：改平台代码时不要碰 `agents/`——那里的东西不属于平台仓库。

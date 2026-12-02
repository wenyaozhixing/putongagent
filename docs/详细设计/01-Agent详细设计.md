# Agent 详细设计

## 1. 定位

Agent 首先是一个**可运行的自描述工作空间**，而不是由平台预先编排出来的一条任务流水线。

```text
Agent
├── agent.md              # Agent 的核心定义
├── skills/               # 实际技能资产
├── knowledge/            # 实际知识资产
├── workflows/            # 实际工作流资产
├── memory/               # 长期记忆（可选）
└── ...                   # 工具、脚本、产物等
```

**`agent.md` 是 Agent 本身的核心定义文件。** 它让任何兼容的 Agent Runtime 在进入工作空间后能够知道“我是谁、我应该怎么做、我现在有什么能力”。

## 2. agent.md

`agent.md` 至少包含四类信息：

```text
Identity
System Instructions
Current Capability Summary
Operating Rules
```

其中 Current Capability Summary 描述当前已存在的：

```text
Skills
Knowledge
Workflows
```

它只保存概要和入口，不复制资产全文。实际内容仍位于对应目录。

示意：

```markdown
# Identity
你是一个视频制作 Agent。

# System Instructions
优先使用已有能力完成用户目标。
如果当前能力不足以可靠完成目标，应修改自己的资产（agent.md / Skill / Knowledge / Workflow），改进自身能力后再继续任务。

# Capabilities
## Skills
- video-analysis — 分析视频素材
- ffmpeg-editing — 使用 FFmpeg 编辑视频

## Workflows
- video-production — 视频制作完整流程

## Knowledge
- video-production — 视频制作知识
```

## 3. Runtime 启动模型

平台不需要替 Agent 解析用户目标、创建 Task、选择 Workflow 或 Skill。

底层 Runtime（如 Pi、Codex、Claude Code、OpenCode 等）加载 Agent Workspace 后，由 Runtime 中的 LLM 根据 `agent.md` 和实际资产自主工作。

```text
Agent Workspace
      ↓
Runtime loads agent.md
      ↓
LLM knows identity + rules + capability summary
      ↓
User request
      ↓
Agent decides how to execute
```

## 4. 用户任务执行

例如用户说：

> 帮我生成一个视频。

Agent 自己判断：

```text
目标
 ↓
检查当前能力
 ↓
已有 video Skill / Workflow？
 ├── Yes → 使用已有能力
 └── No  → 根据 System Instructions 修改自己的资产
```

因此 Task、Plan、Workflow 选择、Skill 选择等是**Agent 的内部工作过程或工作产物**，不是平台必须提前创建的对象。

## 5. Agent 与 Runtime 的边界

```text
Agent
├── 定义自己是谁
├── 描述自己有什么
├── 决定怎么完成目标
├── 使用 Skill / Knowledge / Workflow
└── 必要时修改自己的资产

Runtime
├── 加载 Agent Workspace
├── 承载 LLM
├── 提供 Shell / File / Tool / MCP 等执行能力
├── 管理 Session
└── 执行 Agent 的决定

Platform
├── 创建 / Fork Agent
├── 管理 Workspace
├── 提供安全边界
└── 提供 Git 等可靠性能力
```

核心原则：

> **平台提供环境，Runtime 负责执行，Agent 决定怎么完成任务。**

## 6. Proto-Agent

Proto-Agent 是平台提供的通用 Agent 母体。它本身已经拥有：

```text
agent.md
+ 基础 Skills
+ 基础 Knowledge
+ 基础 Workflows
+ 自改进能力说明
```

创建新 Agent 时复制 / Fork Proto-Agent，形成新的 Agent Workspace，并拥有独立的资产与版本历史。

## 7. Agent State

```text
Stable Agent State = Workspace Content + Git Revision
```

Runtime Session、当前上下文、临时变量等不属于稳定 Agent 定义。

## 8. Version

Agent 的稳定版本直接由 Git revision 表达：

```text
commit A → Agent State A
commit B → Agent State B
```

不建立独立 AgentVersion 数据模型。

## 9. Loader

平台只负责最小的 Workspace 校验：

```text
load_agent(path)
validate_workspace(path)
read_agent_md(path)
get_git_revision(path)
```

平台可以检查 `agent.md`、资产目录、Workflow 格式和引用是否有效，但不替 Agent 做任务级规划。

## 10. 核心原则

- Agent 是 Workspace。
- `agent.md` 定义 Agent 本身，是 Runtime 进入 Agent 的第一入口。
- `agent.md` 保存身份、系统提示词和当前能力概要；资产全文保存在对应目录。
- Runtime 加载 `agent.md` 后，由 Agent 自主理解用户请求和组织执行。
- 平台不预先生成 Chat → Task → Workflow → Action → Skill 链。
- Task / Plan / Workflow / Skill 的具体使用由 Agent 根据目标和当前能力决定。
- 进化是 Agent 修改自身资产（agent.md / Skill / Knowledge / Workflow）的过程。
- Git revision 是稳定状态事实来源。

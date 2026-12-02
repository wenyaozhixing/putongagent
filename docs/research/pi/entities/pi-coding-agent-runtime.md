# Pi Coding Agent Runtime

## 来源
- 文档来源: /home/ylb/.nvm/versions/node/v24.18.0/lib/node_modules/@earendil-works/pi-coding-agent/README.md
- SDK 文档: docs/sdk.md
- 置信度: 高 (官方文档)

## 内容

### 概述

Pi 是一个最小化的终端编码 harness，核心理念是**可扩展性优先**——通过 Extensions、Skills、Themes、Prompt Templates 定制工作流，而不是修改核心。

### 运行模式 (Run Modes)

| 模式 | 用途 | 特点 |
|------|------|------|
| **Interactive Mode** | 交互式 TUI | 编辑器、聊天历史、所有内置命令 |
| **Print Mode** | 单次执行 | 发送 prompt，输出结果后退出 |
| **RPC Mode** | 子进程集成 | JSON-RPC over stdin/stdout，语言无关 |
| **SDK Mode** | 应用嵌入 | TypeScript SDK，直接访问 agent 状态 |

### 核心组件

#### 1. ModelRuntime
- 管理模型和凭证 (API keys, OAuth tokens)
- 支持多 provider (Anthropic, OpenAI, Google 等)
- 凭证解析优先级: Runtime overrides → auth.json → 环境变量 → fallback resolver

#### 2. AgentSessionRuntime
- 管理会话生命周期 (new/switch/fork/clone/import)
- 重建 cwd 绑定的运行时状态
- 内置 interactive/print/RPC 模式使用此层

#### 3. SessionManager
- 会话持久化 (JSONL 树结构)
- 支持分支、合并、标签
- 存储路径: `~/.pi/agent/sessions/`

#### 4. SettingsManager
- 全局设置: `~/.pi/agent/settings.json`
- 项目设置: `<cwd>/.pi/settings.json` (覆盖全局)
- 支持 in-memory 模式 (测试用)

#### 5. DefaultResourceLoader
- 资源发现: extensions, skills, prompts, themes, context files
- 搜索路径: `~/.pi/agent/` 和 `.pi/` (项目级)

### 扩展机制

#### Extensions (TypeScript 模块)
```typescript
export default function (pi: ExtensionAPI) {
  pi.registerTool({ name: "deploy", ... });
  pi.registerCommand("stats", { ... });
  pi.on("tool_call", async (event, ctx) => { ... });
}
```
- 自定义工具、命令、键盘快捷键
- 事件处理器、UI 组件
- 放置: `~/.pi/agent/extensions/` 或 `.pi/extensions/`

#### Skills (Markdown 能力包)
```markdown
# My Skill
Use this skill when the user asks about X.
## Steps
1. Do this
2. Then that
```
- 遵循 Agent Skills 标准
- 放置: `~/.pi/agent/skills/` 或 `.agents/skills/`

#### Prompt Templates
- 可复用的 Markdown 提示模板
- 使用 `/name` 展开
- 放置: `~/.pi/agent/prompts/` 或 `.pi/prompts/`

#### Themes
- 内置: `dark`, `light`
- 热重载支持
- 放置: `~/.pi/agent/themes/` 或 `.pi/themes/`

### SDK 使用示例

```typescript
import { createAgentSession, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";

// 基础用法
const modelRuntime = await ModelRuntime.create();
const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(),
  modelRuntime,
});

// 事件订阅
session.subscribe((event) => {
  if (event.type === "message_update") {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});

// 发送 prompt
await session.prompt("What files are in the current directory?");
```

### 与 Proto-Agent 的关系

| Proto-Agent 概念 | Pi 对应概念 | 说明 |
|------------------|-------------|------|
| agent.md | AGENTS.md / CLAUDE.md | 项目指令文件 |
| skills/ | Skills | 能力定义 |
| knowledge/ | (无直接对应) | Pi 不内置知识库，需自行构建 |
| workflow-steps.py | Extensions | 流程控制逻辑 |
| scripts/ 门禁 | Extensions + Tools | 可通过自定义工具实现 |

## 关键设计原则

1. **可扩展性优先**: 核心最小化，功能通过扩展实现
2. **无 MCP**: 用 CLI 工具或扩展替代
3. **无 sub-agents**: 用 tmux 或扩展实现
4. **无权限弹窗**: 用容器或扩展自定义确认流程
5. **无 plan mode**: 写文件或用扩展实现

## 参考

- 官方文档: https://pi.dev
- GitHub: https://github.com/nicholasgriffintn/pi
- npm: @earendil-works/pi-coding-agent

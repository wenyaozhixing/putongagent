# Runtime Configuration Guide

> 置信度：高 | 来源：engine/runtime/ + CLAUDE.md | 最后更新：2026-10
>
> 运行时**怎么变成可用**（三条接入通道、family 合并、为什么 Claude 不能指定连接模型、dsh 怎么挂平台连接）见 [Runtime Activation](runtime-activation.md)。

## 概念

Runtime 是真正执行 LLM 交互的底层 harness。平台通过 Runtime Adapter 提供统一接入，但**统一 Adapter，不统一 Runtime**。

## 内置 Runtime Providers

| Provider | 说明 | 默认列出 |
|----------|------|---------|
| `pi-sdk` | Pi Coding Agent SDK（默认，**唯一随包发布**的运行时） | ✅ |
| `opencode` | OpenCode CLI（扫用户本机装的） | ✅ |
| `dsh-acp` | DSH 自带 ACP 入口（`dsh --profile acp`）：对话/身份/工具事件走 JSON-RPC over stdio，**模型可在会话中途切换**；能用平台连接里的模型 | ✅（family 默认） |
| `dsh` | DSH 契约 CLI（`--profile headless --json` + `--patch`），全事件流式 | ✅（family 旁路） |
| `claude-acp` | Claude Code 的 ACP 入口（`@agentclientprotocol/claude-agent-acp`）：提示词/身份不进 argv；**平台按需安装**（不预装、不进安装包） | ✅（family 默认） |
| `claude` | Claude Code CLI（spawn 用户自己的 `claude`，stream-json 全事件流；契约驱动，身份走 `--append-system-prompt-file`） | ✅（family 旁路） |
| `codex` | Codex CLI（扫用户本机装的） | ✅ |
| `pi` / `claude-headless` / `dsh-headless` | 通用 process 回退，**无真实流式**（版本太老时的兜底） | ❌（需 `RUNTIME_PROVIDERS` 显式启用） |

除 `pi-sdk` 外全部"扫这台机器上用户自己装的 CLI"：**没装就是 `healthy: false`**，不是错误。启用非默认 provider：设置环境变量 `RUNTIME_PROVIDERS`；声明式加一个 CLI 写到 `<dataRoot>/runtime/providers.json`（或 `RUNTIME_CUSTOM_PROVIDERS`）。

**目录按 family 合并**（`common/engine/runtime/families.ts`）：`claude` 家族 = `claude-acp`(默认) + `claude`(旁路)，`dsh` 家族 = `dsh-acp`(默认) + `dsh`(旁路)。界面上每家人只有一行；老会话绑在旁路通道上照样能跑。模型能力随通道不同：`claude-acp` 只有「运行时默认模型」，`dsh-acp` 可指定模型。详见 [Runtime Activation](runtime-activation.md)。

## 模型连接配置

文件：`runtime/model-connections.json`

```json
[
  {
    "id": "deepseek",
    "name": "DeepSeek",
    "baseUrl": "https://api.deepseek.com",
    "anthropicBaseUrl": "https://api.deepseek.com/anthropic",
    "apiKey": "sk-xxx",
    "models": ["deepseek-chat", "deepseek-reasoner"]
  }
]
```

- 平台级单个配置文件
- 自动合并内置默认 provider
- 写 `{"id": "xxx", "removed": true}` 可隐藏内置 provider
- `list()` 只暴露 `hasApiKey`，`listForRuntime()` 返回真实 apiKey
- **协议兼容决定谁能用**：有 `baseUrl`（OpenAI 兼容）或 `anthropicBaseUrl` 的连接，`pi-sdk` 与 `dsh-acp` 都能接；`models` 是手写模型 id（端点 `/models` 不通时的兜底）
- 连接在 `claude-acp` / `claude` 下**不出现**：Claude Code 只认原生模型名，第三方 id 会触发减配装配（见 Runtime Activation）

## Agent Runtime 配置

文件：`agents/<name>/.agent/runtime.yaml`

```yaml
provider: pi-sdk      # Runtime provider
model: deepseek       # 模型 ID（对应 model-connections.json 的 id）
permissions: workspace-write  # 权限级别
```

**注意**：凭证和 baseUrl 属于平台（model-connections.json），不属于 Agent。配置坏了只警告并回退平台默认。

## 思考强度

平台统一档位：`low | medium | high | max`

- 不设置时不发任何值，保持模型默认
- 各 adapter 映射到自己的原生等级
- **dsh 和 pi-sdk 词汇不同**：
  - pi-sdk 顶档叫 `xhigh`
  - dsh 顶档叫 `max`
  - opencode 顶档也是 `max`
- 切换思考强度靠清掉 `runtimeSessionId` 重建

## Runtime Adapter 接口

```typescript
interface RuntimeAdapter {
  createSession(agent, model, thinkingLevel): Promise<RuntimeSession>
  resumeSession(sessionId): Promise<RuntimeSession>
  send(sessionId, message): AsyncIterable<RuntimeEvent>
  subscribe(sessionId, callback): void
  abort(sessionId): Promise<void>
}
```

## 原生事件映射

| 平台事件 | 说明 |
|---------|------|
| `agent_started` | Agent 开始执行 |
| `message_delta` | 消息增量 |
| `reasoning` | 推理过程 |
| `tool_started` | 工具调用开始 |
| `tool_completed` | 工具调用完成 |
| `agent_completed` | Agent 执行完成 |
| `agent_error` | 执行出错 |
| `run_cancelled` | 执行被取消 |

## Busy Guard

每个 adapter 有 busy guard：上一轮没结束再 `send` 会抛 "session is busy"。

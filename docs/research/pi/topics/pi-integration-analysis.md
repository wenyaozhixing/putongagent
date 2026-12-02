# Pi 集成方式分析

## 来源
- 分析来源: proto-agent workflow-steps.py 与 Pi SDK 文档对比
- 置信度: 高 (基于实际代码结构分析)

## 内容

### 当前 Proto-Agent 的 Workflow 模式

```text
┌─────────────────────────────────────────────────────────────┐
│                    workflow-steps.py                        │
│  (Python 脚本，确定性调度 + 门禁检查)                       │
├─────────────────────────────────────────────────────────────┤
│  Step 1 → 脚本门禁 → Step 2 → 脚本门禁 → ... → Step N     │
│      ↓              ↓              ↓                        │
│  call_agent()   check_stepN()   call_agent()               │
└─────────────────────────────────────────────────────────────┘
         ↓                              ↓
    ┌─────────┐                   ┌─────────┐
    │   Pi    │                   │   Pi    │
    │ (LLM)  │                   │ (LLM)  │
    └─────────┘                   └─────────┘
```

**特点:**
1. **外部调度**: Python 脚本控制流程，Pi 只是被调用的 LLM
2. **会话管理**: 通过 `call_agent()` 函数，可能每次新会话或续接
3. **门禁检查**: 确定性代码检查落盘产物
4. **错误处理**: 空响应重试、门禁打回、即时自学习

### Pi 的集成方式选项

#### 选项 1: RPC Mode (推荐 ✅)

```text
┌─────────────────────────────────────────────────────────────┐
│                    workflow-steps.py                        │
│  (Python 脚本，通过 stdin/stdout 与 Pi RPC 通信)            │
├─────────────────────────────────────────────────────────────┤
│  Step 1 → JSON-RPC → Pi RPC Mode → 门禁 → Step 2 → ...    │
│      ↓                    ↓                                  │
│  send_prompt()        {"type":"prompt","text":"..."}        │
│  receive_response()   {"type":"text_delta","delta":"..."}   │
└─────────────────────────────────────────────────────────────┘
```

**优势:**
- 语言无关: Python 通过 stdin/stdout 与 Pi 通信
- 进程隔离: Pi 运行在独立进程，崩溃不影响调度脚本
- 会话连续性: 通过 RPC 协议保持同一会话上下文
- 实时流: 可以接收 streaming 响应

**实现方式:**
```python
import subprocess
import json

class PiRPCClient:
    def __init__(self):
        self.proc = subprocess.Popen(
            ["pi", "--mode", "rpc", "--no-session"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True
        )
    
    def send_prompt(self, prompt: str):
        msg = json.dumps({"type": "prompt", "text": prompt})
        self.proc.stdin.write(msg + "\n")
        self.proc.stdin.flush()
    
    def receive_response(self) -> str:
        # 读取 JSONL 响应
        response = []
        while True:
            line = self.proc.stdout.readline()
            if not line:
                break
            event = json.loads(line)
            if event.get("type") == "text_delta":
                response.append(event.get("delta", ""))
            if event.get("type") == "message_end":
                break
        return "".join(response)
```

#### 选项 2: SDK Mode (TypeScript/Node.js)

```text
┌─────────────────────────────────────────────────────────────┐
│              workflow-steps.ts (Node.js)                    │
│  (TypeScript 脚本，直接调用 Pi SDK)                         │
├─────────────────────────────────────────────────────────────┤
│  Step 1 → session.prompt() → 门禁 → Step 2 → ...           │
│      ↓                                                      │
│  createAgentSession() → session.subscribe() → 事件流       │
└─────────────────────────────────────────────────────────────┘
```

**优势:**
- 类型安全: 完整的 TypeScript 类型支持
- 直接访问: 可以访问 agent 内部状态
- 事件驱动: 通过 subscribe() 接收所有事件
- 会话管理: 内置 SessionManager

**实现方式:**
```typescript
import { createAgentSession, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";

async function runStep(prompt: string): Promise<string> {
  const modelRuntime = await ModelRuntime.create();
  const { session } = await createAgentSession({
    sessionManager: SessionManager.inMemory(),
    modelRuntime,
  });
  
  let response = "";
  session.subscribe((event) => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      response += event.assistantMessageEvent.delta;
    }
  });
  
  await session.prompt(prompt);
  await session.agent.waitForIdle();
  
  return response;
}
```

#### 选项 3: Print Mode (最简单)

```text
┌─────────────────────────────────────────────────────────────┐
│                    workflow-steps.py                        │
│  (Python 脚本，调用 pi -p 命令)                             │
├─────────────────────────────────────────────────────────────┤
│  Step 1 → os.system("pi -p '...'") → 门禁 → Step 2 → ...  │
└─────────────────────────────────────────────────────────────┘
```

**优势:**
- 最简单: 无需额外依赖
- 一次性执行: 适合简单任务

**劣势:**
- 无会话连续性: 每次调用都是新会话
- 无流式输出: 必须等待完整响应
- 进程管理: 需要处理子进程

#### 选项 4: Interactive Mode (不推荐用于自动化)

```text
┌─────────────────────────────────────────────────────────────┐
│  Pi Interactive Mode (TUI)                                  │
│  (人工交互，不适合脚本自动化)                                │
└─────────────────────────────────────────────────────────────┘
```

**不推荐原因:**
- 需要 TUI 环境
- 人工交互为主
- 难以脚本化控制

### 推荐方案: RPC Mode

**理由:**

1. **与现有架构兼容**: workflow-steps.py 是 Python，RPC Mode 支持语言无关通信
2. **保持进程隔离**: Pi 崩溃不影响调度脚本
3. **会话连续性**: 可以保持同一会话上下文，修复轮有前文
4. **实时流**: 可以接收 streaming 响应，用于进度显示
5. **门禁检查兼容**: 产物仍然落盘，门禁逻辑不变

### 迁移路径

```text
当前: workflow-steps.py → call_agent() → Pi CLI (print mode)
      ↓
目标: workflow-steps.py → PiRPCClient → Pi RPC Mode
      ↓
门禁检查: 保持不变 (纯文件检查)
```

**最小改动:**
1. 在 workflow-steps.py 中添加 `PiRPCClient` 类
2. 修改 `call_agent()` 函数使用 RPC 通信
3. 保持 `check_stepN()` 函数不变

## 示例

### workflow-steps.py 集成 RPC Mode

```python
# 在 workflow-steps.py 中添加

class PiRPCClient:
    """Pi RPC 客户端，通过 stdin/stdout 与 Pi 通信。"""
    
    def __init__(self):
        self.proc = subprocess.Popen(
            ["pi", "--mode", "rpc", "--no-session"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True
        )
    
    def send_prompt(self, prompt: str) -> str:
        """发送 prompt 并等待完整响应。"""
        msg = json.dumps({"type": "prompt", "text": prompt})
        self.proc.stdin.write(msg + "\n")
        self.proc.stdin.flush()
        
        response = []
        while True:
            line = self.proc.stdout.readline()
            if not line:
                break
            event = json.loads(line)
            if event.get("type") == "text_delta":
                response.append(event.get("delta", ""))
            if event.get("type") == "message_end":
                break
        
        return "".join(response)
    
    def close(self):
        self.proc.terminate()

# 修改 call_agent 函数
def call_agent(prompt: str, **kwargs) -> str:
    """通过 RPC 调用 Pi。"""
    client = PiRPCClient()
    try:
        return client.send_prompt(prompt)
    finally:
        client.close()
```

## 参考

- Pi RPC 文档: docs/rpc.md
- Pi SDK 文档: docs/sdk.md
- 当前实现: scripts/workflow-steps.py
- 关联: [[../entities/pi-coding-agent-runtime]]

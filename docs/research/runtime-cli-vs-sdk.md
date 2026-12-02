# Runtime 接入方式调研：CLI vs SDK（pi / opencode / dsh）

> 状态：调研结论 + 方案建议
> 适用范围：`engine/runtime/` 抽象层对底层 Agent Harness 的接入方式
> 结论速览：**分层接入 —— 能走官方 SDK/本地服务的就走 SDK；必须走进程的用受管 CLI 协议（RPC/JSONL/HTTP），禁止裸解析人类 TUI。**

---

## 1. 背景与问题

平台（proto-agent）不自己实现 Agent Loop，而是把执行委托给底层 Harness
（pi / opencode / dsh 等）。当前 `engine/runtime/` 已经存在一层抽象：

```text
SessionService ──▶ RuntimeRegistry ──▶ RuntimeAdapter
                                        ├── PiRuntimeAdapter      (pi --mode rpc, stdio JSONL)
                                        ├── OpenCodeRuntimeAdapter(opencode serve + 本地 HTTP)
                                        ├── ProcessRuntimeAdapter (dsh / codex / claude: CLI 子进程)
                                        └── healthCheck / cancel / resume 统一契约
```

抽象层是 **Adapter 模式**：对上层暴露统一接口
（`createSession / run / resumeSession / cancel / healthCheck / capabilities`），
对下层按 Runtime 各自接入。本文要回答的问题是：**每个 Runtime 的接入层，
到底该用「命令行（CLI）」还是「SDK」，依据是什么。**

### 关键辨析

这里说的 CLI / SDK 不是产品形态的对立，而是**集成接口**的三种真实形态：

| 形态 | 含义 | 示例 |
|------|------|------|
| **受管进程协议** | spawn 常驻/一次性进程，按官方协议读写（JSONL RPC、HTTP、JSON） | `pi --mode rpc`、`opencode serve` + HTTP |
| **官方 SDK（同进程）** | 以 npm 依赖形式把 Harness 作为库 require/import，直接调类型化 API | `createAgentSession()`（pi）、`@opencode-ai/sdk`（opencode） |
| **裸 CLI 文本** | spawn 一次性命令、读 stdout 文本 / 解析人类 TUI 输出 | `dsh --profile headless "job"`、`pi -p` |

现有代码的正确之处是：**三层都已经避开了裸 TUI 解析**（pi 用 rpc、opencode 用 serve HTTP、
dsh 用 headless 纯文本）。本文在此基础上判断下一步：是否/何时升级为官方 SDK。

---

## 2. 三个 Runtime 的接入面事实核查（2026-02 本地实测）

### 2.1 pi —— `@earendil-works/pi-coding-agent`

本地版本 0.84.1，npm 全局安装。

**本质：这是一个 Node/TypeScript 应用 + 官方 JS API，CLI 只是它的 bin 壳。**

`package.json` 关键字段：

```jsonc
{
  "name": "@earendil-works/pi-coding-agent",
  "version": "0.84.1",
  "main": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": {
    ".":            { "import": "./dist/index.js" },   // SDK 主入口
    "./rpc-entry":  { "import": "./dist/rpc-entry.js" },
    "./client":     { "import": "./dist/client/index.js" } // RemoteSession/Transcript
  },
  "bin": { "pi": "dist/cli.js" }
}
```

官方导出（节选，来自 dist/index.d.ts）包括：

```text
createAgentSession / createAgentSessionFromServices
AgentSessionRuntime / SessionManager / ModelRuntime / ModelRegistry
RpcClient / runRpcMode / runPrintMode        ← RPC 协议的官方客户端/服务端实现
RemoteSession / TranscriptState              ← ./client 子路径
loadSkills / loadSkillsFromDir / formatSkillsForPrompt
```

CLI 支持的模式：

```text
--mode text|json|rpc   --print/-p  --continue/-c  --session <id|path>
--session-id <id>      --fork      --no-session   --session-dir <dir>
--append-system-prompt <text|file>
```

**结论**：pi 的「官方集成接口」是 **JS SDK（同进程）与 RPC 协议（进程）并列存在**。
CLI `-p` 是给人类/一次性脚本用的。当前 proto-agent 通过 `--mode rpc` 常驻进程封装，
协议层是自维护的 JSONL 解析（`adapters/pi.ts` 手写 RPC client）。

### 2.2 opencode —— `opencode-ai` + `@opencode-ai/sdk`

本地 CLI 版本 1.18.29；SDK 见下。

**本质：平台二进制（.exe 分发）+ 官方 TypeScript SDK 两个 npm 包。**

```text
opencode-ai            # bin: opencode（内含平台二进制；deps 为空，自带二进制）
@opencode-ai/sdk       # 官方 TypeScript 客户端库（本地已见 1.18.16，exports 含 ./. /client /server /v2…）
```

CLI 提供的服务形态：

```text
opencode serve     # 无头本地 HTTP server（session/message/abort/health API）
opencode acp       # Agent Client Protocol（ACP）server —— 标准化的 agent 间协议
opencode run       # 一次性任务（文本输出）
opencode session   # 会话管理
opencode attach    # 连接已运行的 server
```

**官方 SDK 有两种使用模式（关键区别）：**

1. **传统 SDK → OpenCode Server（HTTP）**：`createOpencode()` 会启动一个 OpenCode server，
   SDK client 通过本地 HTTP 调用；或对已运行的 server 用 `createOpencodeClient({ baseUrl })`
   纯客户端连接。`@opencode-ai/sdk` 的 `.`/`/client`/`/server` 导出即此模式。
2. **V2 嵌入模式（无需 HTTP 跳转）**：SDK 的 `v2` 子路径把 OpenCode 的 server/router 直接
   host 在宿主进程内（无 HTTP listener、无网络 hop），session / tools / plugins / runtime
   都在进程内解析。官方把这种形态描述为 "hosts OpenCode directly inside your application"。
   本机 1.18.16 的 `v2` 入口当前暴露 `createOpencode()`（client+server 一体、可传 options），
   更新的版本按用户观察已演进为 `OpenCode.create()` 之类的类式 API —— 语义一致：**进程内托管**。

现有封装（`adapters/opencode.ts`）实际是：`spawn opencode serve`（每个 project 一个端口）
→ 对本地 HTTP API 手写 fetch 客户端 → 自维护 session 元数据。**这是"受管进程 + 本地 HTTP"，
在分类上已经属于『CLI 提供的本地服务接口』。升级方向是直接用官方 SDK 客户端（`createOpencodeClient`
连现有 serve），或进程内 V2（免 HTTP）—— 取决于是否需要进程隔离。**

### 2.3 dsh —— DeepSeek Harness（`@deepseek-ai/dsh`）—— **有官方 SDK（此前结论有误，已修正）**

**核查依据：github.com/deepseek-ai/deepseek-harness 源码（本机 shallow clone 验证），
而非仅看旧版 npm 包的 exports 字段。**

本地 npm 全局版本 0.1.1-rc.2（旧）；仓库最新为 0.1.2-rc.1 / 0.1.3-alpha.1。

**本质：Cordis 插件平台 + profile 概念。对外集成面有三层：CLI profiles、官方 SDK（TS + Python）、以及 Web/内部 HTTP。**

```text
dsh --profile headless "task"   # 一次全新持久化会话，打印最终答案并退出
dsh --profile web               # 浏览器 UI + HTTP API（本仓库正在用的形态）
dsh --profile sdk               # ★ SDK profile：stdio JSON-RPC server，SDK client 的运行时对端
dsh --profile sdk --dump-default-config   # 初始化/查看该 profile
dsh plugin --profile sdk add <bundle>     # 给 sdk profile 装自定义 bundle
```

仓库 SDK 事实（`packages/sdk/` 与 `python/`）：

- **TypeScript SDK：`@deepseek-ai/dsh-sdk-client`**（源码 version 0.1.3-alpha.1，
  npm 已发布到 0.1.2-rc.1）。README 标题："drive a Harness runtime from another process"。
  提供两层 API：
  - `DeepSeekHarness`（高层）：`spawn 同版本 dsh --profile sdk` → `run(prompt, {sessionId})` →
    `RunResult { sessionId, finalResponse, events, notifications }`；`session(id?)` 开/复用会话。
  - `HarnessClient`（低层）：显式 `start/initialize/prompt/request/close` +
    `subscribe()` 事件订阅（agent 状态、subagent 完成等）。
- **配套包**：`@deepseek-ai/dsh-sdk-protocol`（JSON-RPC 线协议）、
  `@deepseek-ai/dsh-sdk-jsonrpc-server`（运行时侧 stdio JSON-RPC server 插件）、
  `@deepseek-ai/dsh-sdk-app`（`dsh --profile sdk` 的 bundle）。
- **Python SDK**：`deepseek-harness-sdk`（+ 自带 runtime wheel `deepseek-harness-runtime-bin`），
  与 TS client 同协议、同为设计孪生；强调 `dsh_home` 必须显式（不静默读 `~/.dsh`）。
- **发布/版本耦合**：published `dsh-sdk-client@0.1.2-rc.1` 依赖
  `@deepseek-ai/dsh@0.1.2-rc.1` —— SDK client 会 spawn **配套同版本**的 dsh，profile 默认 `sdk`。

> **状态更新（2026-02 实测）**：本机 `@deepseek-ai/dsh` 已升级到 **0.1.2-rc.1**，
> `dsh --profile sdk` 已可用（`Usage: serve DeepSeek Harness SDK clients over stdio JSON-RPC`），
> `~/.dsh/profiles/sdk` 已初始化，安装目录含 `dsh-sdk-app` / `dsh-sdk-jsonrpc-server` /
> `dsh-sdk-protocol` / `dsh-sdk-minimal` bundle。**DSH SDK 接入路径已就绪**，
> 下一步只需在 proto-agent 引入 `@deepseek-ai/dsh-sdk-client` 并写 DshSdkRuntimeAdapter。

**结论（修正）**：dsh **有官方 SDK，且是 monorepo 一等公民**（TS 与 Python 双实现 + 专属
`dsh --profile sdk` 运行时 profile）。此前"无 SDK、只能走 headless CLI"的判断基于旧版 npm 包，
不成立。真正约束是**版本配套**：接入 SDK 需把 proto-agent 依赖的 dsh 升到 ≥0.1.2-rc.1（已完成），
并为每个 Agent workspace 使用独立/显式 `DSH_HOME`（与 Python SDK 的 `dsh_home` 语义一致）。

---

## 3. CLI vs SDK 对比矩阵

评价维度：接入成本、类型安全、会话恢复(多轮)、流式、事件(工具/进度)、取消、
版本耦合、进程隔离(稳定性)、部署耦合、维护负担。

| 维度 | pi：官方 SDK (同进程) | pi：--mode rpc (进程) | opencode：@opencode-ai/sdk (HTTP client) | opencode：serve+手写 HTTP（现状） | dsh：官方 SDK client（spawn `--profile sdk`，stdio JSON-RPC） | dsh：headless CLI（现状） |
|------|------|------|------|------|------|------|
| 类型安全 | ★★★ 官方 d.ts | ★ 自维护 JSONL 类型 | ★★★ 官方类型 | ★ 手写 fetch+any | ★★★ 官方 d.ts（client+protocol） | ★ 文本字符串 |
| 接入成本 | 低(加依赖直接 import) | 中(自写协议状态机) | 低(引 SDK 即可) | 中(自写 client) | 低(引 `dsh-sdk-client`，spawn 一次 runtime 复用) | 低(纯 spawn) |
| 会话恢复 | ★★★ SessionManager | ★★★ RPC 内保持 | ★★★ 官方 session API | ★★ 自维护 | ★★★ `run(..., {sessionId})` / `session(id)` 复用会话 | ★★ 每跑新会话/文件恢复 |
| 流式/事件 | ★★★ subscribe 事件 | ★★ 自解析 message_update | ★★★ SDK 事件 | ★★ 自解析 parts | ★★★ notifications / subscribe（agent 状态、subagent、inbox） | ★ 一次性文本 |
| 取消/清理 | ★★ 进程内 signal | ★★★ abort RPC | ★★★ 官方 abort | ★★ 自写 abort 调用 | ★★★ client `close()`（EOF→SIGTERM→SIGKILL 阶梯） | ★ 只能杀进程 |
| 版本耦合 | 中(随 npm 锁版本) | 低(协议稳定即可) | 中(随 SDK 版本) | 低(HTTP 路径耦合) | ★★ 中偏强：client 会 spawn **配套同版本 dsh** | 低(CLI 参数耦合) |
| 进程隔离 | 低(同进程,崩溃影响宿主) | ★★★ 独立进程 | ★★★ server 独立进程 | ★★★ 独立进程 | ★★★ 独立子进程（runtime 由 SDK spawn） | ★★★ 独立进程 |
| 依赖体积 | 中(全量库) | 无(外部已装) | 中 | 无 | 中(client 依赖同版本 dsh，运行时复用) | 无 |
| 官方演进风险 | SDK 破坏性变更需跟进 | 协议字段变动需跟进 | SDK 破坏性变更需跟进 | HTTP 字段变动需跟进 | SDK + dsh 版本需同步升级 | CLI 输出变动需跟进 |

### 观察

1. **pi 的 SDK 优势最明显**：官方 API 与 CLI 同源同版本，类型、会话、事件全套；
   且 proto-agent 是 Node 项目，同进程集成成本最低。唯一顾虑是同进程崩溃传染，但
   pi 官方 `createAgentSession` 是可嵌入 API，本就不要求独立进程；需要隔离时也可
   保留 rpc 常驻进程方案。
2. **opencode 的官方 SDK 面向 serve HTTP**，与现状「serve + 手写 HTTP」几乎同构，
   把 fetch+any 换成 `@opencode-ai/sdk` 即可拿到类型与事件，风险低、收益直接。
3. **dsh 有官方 SDK（TS `dsh-sdk-client` / Python `deepseek-harness-sdk`），且专设
   `dsh --profile sdk` 运行时**：client spawn 配套版本的 dsh 子进程、走 stdio JSON-RPC，
   提供 `sessionId` 级会话复用与事件/通知订阅 —— 与抽象层
   `resumeSession(id)` 语义天然吻合。真正约束是**版本配套与显式 DSH_HOME**
   （≥0.1.2-rc.1；独立 home，不污染 `~/.dsh`）。headless 仍可作轻量备选。

---

## 4. 建议方案

### 4.1 总原则：按 Runtime 的官方事实分层，不搞一刀切

```text
       RuntimeAdapter（统一契约：create/run/resume/cancel/health）
                     │
      ┌──────────────┼──────────────────────┐
      │              │                      │
   pi              opencode               dsh
  官方 SDK         官方 SDK                官方 SDK client
 (同进程首选)   (serve + @opencode-ai/sdk)   (spawn dsh --profile sdk)
                                            (headless CLI 作轻量备选)
```

### 4.2 各 Runtime 的推荐接入

| Runtime | 推荐方式 | 原因 | 备选 |
|---------|---------|------|------|
| **pi** | **官方 SDK**（`createAgentSession`/`SessionManager`，同进程） | 官方 JS API 完整、类型安全、会话/事件/技能原生；proto-agent 本就是 Node | `--mode rpc` 常驻进程（需强隔离时） |
| **opencode** | **官方 SDK** `@opencode-ai/sdk` + 现有 `serve` 进程 | 已有 serve 底座；把自写 fetch 换成官方 client，风险最小 | ACP（多 agent 互通演进方向） |
| **dsh** | **官方 SDK** `@deepseek-ai/dsh-sdk-client`（spawn `dsh --profile sdk`，stdio JSON-RPC） | 官方一等公民（TS+Python）；`sessionId` 会话复用、事件订阅、干净 teardown；与抽象层 resume 语义匹配 | headless CLI（旧版本无 sdk profile 时的兜底） |

### 4.3 代码落点

1. `engine/runtime/adapters/pi-sdk.ts`（新增）：基于 `@earendil-works/pi-coding-agent`
   的 `createAgentSession` 实现 RuntimeAdapter；保留现有 `pi.ts` 的 RPC 实现作为
   `pi-rpc`（供隔离部署/配置切换）。在 `factory.ts` 用配置开关选择。
2. `engine/runtime/adapters/opencode.ts`（改造）：把手写 `fetchJson` 层替换为
   `@opencode-ai/sdk` 生成的 client（或保留 `serve` + 使用 SDK 客户端）；`package.json`
   增加依赖 `@opencode-ai/sdk`。
3. `engine/runtime/adapters/dsh-sdk.ts`（新增，推荐）：基于 `@deepseek-ai/dsh-sdk-client`
   （`DeepSeekHarness` / `HarnessClient`），spawn `dsh --profile sdk`；
   每个 Agent 用独立/显式 `DSH_HOME`；`createSession` → `harness.session(id?)`，
   `run/resumeSession` → `harness.run(prompt, { sessionId })`，
   `cancel` → client teardown（EOF→SIGTERM→SIGKILL）或协议级 cancel；
   原 `createDshAdapter`（headless CLI）保留为低版本 dsh 的兜底路径。
4. `engine/runtime/adapters/dsh.ts`（微调，兜底）：保留 headless CLI 封装；
   把 `$DSH_HOME` / 会话目录显式化并标注 resume 能力边界。
5. `engine/runtime/types.ts`：给 `RuntimeCapabilities` 增加
   `sdk?: boolean; protocol?: "sdk"|"rpc"|"cli-http"|"cli-text"` 之类的元数据，
   供上层与 UI 呈现「该 Runtime 用哪种接入」。

### 4.4 需要先做的小实验（POC 顺序）

1. pi SDK：在独立脚本里 `createAgentSession` 跑一个 2 轮对话 + 工具调用，验证
   事件流与 session 恢复 API 与 proto-agent `RuntimeAdapter` 语义一致（3 分任务）。
2. opencode SDK：现有 `serve` 不动的条件下，用 `@opencode-ai/sdk` 重连同一 server
   完成一次 message + abort，验证 HTTP 路径完全兼容（10 分钟任务）。
3. dsh SDK：把本机 dsh 升级到 ≥0.1.2-rc.1，在独立 `DSH_HOME` 下
   `dsh --profile sdk --dump-default-config` 初始化，然后写一个最小脚本用
   `DeepSeekHarness.run("hi", { sessionId })` 跑两次同一 session，验证事件订阅与
   会话复用（30 分钟任务；若 dsh 版本无法升级，退回 headless 兜底并置
   `capabilities.sessionResume=false`）。

### 4.5 验收标准

- `engine/runtime` 对 pi/opencode/dsh 三种接入方式，上层 `SessionService` 代码零改动。
- runtime 切换只靠 `RUNTIME_PROVIDER` / `RUNTIME_*` 环境变量（保持现状约定）。
- pi / opencode / dsh 测试覆盖 SDK 路径；现有 rpc/process/headless 路径保留并通过测试（回归保护）。
- 文档记录每个 runtime 的接入方式与能力边界（含 dsh 的版本配套与 DSH_HOME 要求）。

### 4.6 已落地：每个 Agent 自选 Runtime + 模型（2026-02 实现）

用户需求「3 个 runtime 都接入，且每个 Agent 可选底层 Runtime 与对应模型」已按下列设计实现并验证：

**数据模型**
- Agent 工作区新增 `.agent/runtime.yaml`：`{ provider, model? }`（`engine/agent/workspace.ts`
  `readRuntimeConfig / writeRuntimeConfig`）；`Agent` 类型与
  `AgentRepository.load / setRuntime(name, runtime)` 支持读写（
  `engine/agent/types.ts`、`repository.ts`）。缺失/空 → 用平台默认。
- `Session` 增加 `model?`（`engine/session/types.ts`），创建时随 Agent 配置落库；
  `RuntimeContext.model` 把选择传给 Runtime adapter（`engine/runtime/types.ts`）。

**Runtime 并存与模型注入**
- `RuntimeProfile` 增 `providers[]`（默认 pi/opencode/dsh 全注册）；
  `createRuntimeRegistry` 不再只注册单 provider（`profile.ts`、`factory.ts`）。
- `RuntimeAdapter` 增可选 `listModels?`；pi 用 `pi --list-models`（解析表格），
  opencode 用 `opencode models`（每行 `provider/model`），dsh 无 CLI 枚举 → 返回空
  （模型由 DSH_HOME/配置决定）。
- 模型注入按实测结论实现：pi 在 spawn 时把 `provider/model` 拆成
  `--provider <p> --model <id>`（`adapters/pi.ts`）；opencode 在 message body 带
  `model:{providerID, modelID}`（`adapters/opencode.ts`）；dsh 无 CLI/env 注入 →
  headless 适配器保持（capabilities 如实标注 sessionResume/cancel=false），
  深层模型路由留给 DshSdkAdapter（POC，见 4.4-3）。

**API / UI**
- `GET /api/runtime/providers`：每个托管 runtime 的 health + capabilities + 模型列表。
- `POST /api/agents` 接受 `runtime`；`POST /api/agents/:name/runtime` 更新/清除。
- `POST /api/sessions` 用 Agent 的 `runtime.provider/model`（无则回退平台默认）。
- UI：首页「创建 Agent」与「设置」页提供 Runtime + 模型下拉（模型随 provider 探测切换）；
  概览与 Agent 卡片展示该 Agent 的 Runtime/Model。

**验证（真实进程）**：`/api/runtime/providers` 返回 pi(486)/opencode(99)/dsh(0)
模型；把 meta-agent 设为 opencode + `opencode/deepseek-v4-flash` 后新建会话
`runtime=opencode, model=…` 正确落库；UI 创建/设置下拉可加载并切换模型列表。

**边界与后续**：dsh 的完整一等接入需 `@deepseek-ai/dsh-sdk-client` 的
`DshSdkAdapter`（每 (provider,model) 一个 `dsh --profile sdk` 子进程，initialize 携带
provider/model；版本须与 dsh 一致，home 建议每 Agent 独立）——作为 POC 排队。

---

## 5. 风险与注意

- **版本演进**：SDK 依赖需 lockfile；跟随上游 breaking change 是持续成本。
  协议路径（rpc/serve/jsonrpc）字段变化同理 —— 建议 SDK 与协议两者都保留单测锚点。
- **dsh 版本配套（新增重点）**：`dsh-sdk-client` 会 spawn **配套同版本**的 dsh 并默认
  `--profile sdk`；本机 0.1.1-rc.2 尚无 `sdk` profile，需升级 ≥0.1.2-rc.1 并初始化
  profile。SDK 强约束独立/显式 `DSH_HOME`（Python SDK 明确不读 `~/.dsh`），
  proto-agent 多 Agent 场景应以 Agent 为单位隔离 home，避免会话/凭据互相污染。
- **同进程风险（pi SDK）**：若宿主进程崩/被 kill，会话执行中断。proto-agent 已有
  「服务重启后 recover stale execution」机制（`recoverStaleExecutions`），SDK 模式
  需确保 agent 执行能响应 abort/中断信号（pi 官方 API 支持 signal / controller）。
- **不要解析人类界面**：任何情况下都不应 spawn TUI 再抓屏（pi 交互模式、opencode
  默认 tui、dsh tui 均不可用于自动化）——已有实现正确规避了这一点，继续保持。

---

## 6. 参考

- pi：`@earendil-works/pi-coding-agent`（本地 0.84.1）`dist/index.d.ts`、`dist/client/index.d.ts`
- opencode：本地 1.18.29 CLI（serve/acp/run）；官方 `@opencode-ai/sdk`（npm）
- dsh：官方仓库 `github.com/deepseek-ai/deepseek-harness`（本次 shallow clone 核查）
  —— `packages/sdk/{protocol,client,server}`、`packages/bundle/sdk-app`（profile `sdk`）、
  `python/{sdk,sdk-runtime}`；npm `@deepseek-ai/dsh-sdk-client`（0.1.2-rc.1 已发布）
- 本仓库既有调研：`docs/research/pi/topics/pi-integration-analysis.md`
- 运行时设计：`docs/详细设计/06-运行时详细设计.md`

> 修正记录：本文件初版据本机旧版 dsh npm 包（0.1.1-rc.2，无 exports/SDK 子路径）
> 误判"dsh 无 SDK"；经 deepseek-harness 仓库源码核查，dsh 官方提供
> TS/Python SDK 与专属 `sdk` profile，上文已按源码事实修正。

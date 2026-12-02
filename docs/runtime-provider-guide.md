# Runtime Provider 添加指南

本文档介绍如何添加新的 Runtime Provider，以及 Runtime 如何接入平台级模型连接。

## 核心边界

平台只负责保存用户的模型连接：

```text
ModelConnection
├── name
├── protocol（openai | anthropic，缺省 openai）
├── provider（可选，Runtime 决定如何解释）
├── baseUrl
└── apiKey
```

## 连接协议（Connection Protocol）

一个提供商可能同时提供 OpenAI 兼容和 Anthropic 两种端点，所以一条连接**每种协议各存一个 base URL**：`baseUrl`（OpenAI 兼容）与 `anthropicBaseUrl`（可选），至少要有其中一个（可以只填 Anthropic）。

`baseUrl` 是**唯一的模型来源**：所有 Runtime 都用它做 OpenAI 兼容的 `GET {baseUrl}/models` 发现（`engine/runtime/model-catalog.ts` 的 `discoverOpenAICompatibleModels`）。模型目录与请求最终走哪种协议无关，所以**没有 Anthropic 专用发现**——不存在对 `{anthropicBaseUrl}/models` 的调用。

`anthropicBaseUrl` 只是告诉平台「这个提供商也能以 Anthropic 协议服务」。Claude Runtime 会把它（连同 `apiKey`）注入子进程的 `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY`，并且只在有它的连接上列模型。

**`anthropicBaseUrl` 填基址，不是完整端点。** SDK 自己会在末尾拼 `/v1/messages`：提供商文档写的是端点 `https://host/provider/v1/messages`，那么要填的是 `https://host/provider`（不然会拼成 `…/messages/v1/messages` → 404）。adapter 会把误填的末尾 `/v1/messages` 或 `/messages` 去掉（`anthropicBaseUrlOf`），但基址本身它猜不出来。

adapter 还会把**从宿主环境继承来的** `ANTHROPIC_*`（以及 `CLAUDE_CODE_OAUTH_TOKEN` / `USE_BEDROCK` / `USE_VERTEX`）清掉再注入连接的值（`withoutHostAnthropicEnv`）。否则如果平台自己是从一个 Claude Code 会话里启动的，宿主的 `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_BASE_URL` 会盖掉连接的凭证，表现为 401 —— 而且 Claude Code 会重试很久才失败，看起来像卡住。

Runtime 在 `RuntimeCapabilities.connectionProtocols` 里声明自己支持哪些协议（缺省 `["openai"]`，所以只有说别的协议的 Runtime 需要显式写）。`connectionProtocols(connection)`（`engine/model-connections/types.ts`）给出连接实际提供哪些协议；两者**没有交集**的连接对该 Runtime 不可用，UI 的模型选择器会标出原因。

平台持久化的老连接只有 `baseUrl`，读取时自然就是 OpenAI-only（`anthropicBaseUrl` 缺省）。

Runtime 负责：

```text
ModelConnection[]
      ↓
连接验证 / Provider 注册
      ↓
模型发现与规范化
      ↓
RuntimeModel[]
      ↓
Agent / Session 选择 opaque model id
```

Agent 不保存 Base URL / API Key；Session 不保存连接凭据；Chat 只看到当前 Runtime 返回的模型目录。

## RuntimeAdapter

一个 Runtime 若支持平台模型连接，应实现：

```typescript
async listModels(connections: ModelConnection[]): Promise<RuntimeModel[]>
async createSession(context: RuntimeContext): Promise<RuntimeSession>
```

`RuntimeContext.connections` 是平台当前全部连接。Runtime 可以自行决定支持哪些连接、如何映射 provider，以及如何生成模型 ID。

模型 ID 对平台是 opaque string。推荐使用 Runtime 私有的 connection-scoped ID，例如：

```text
connection:<connection-id>:<encoded-model-id>
```

平台不能根据模型字符串猜 provider，也不能自己请求 `/models`。

## OpenAI-compatible Runtime

项目提供 `engine/runtime/model-catalog.ts`，用于 Runtime 内部执行 OpenAI-compatible `/models` 发现。它仍然属于 Runtime 层，不属于平台模型服务。

```typescript
const models = await discoverOpenAICompatibleModels(connection);
return models.map((model) => toConnectionModel(connection, model, "My Runtime"));
```

Runtime 随后把连接注册到自己的 Provider 机制中。

## Pi Runtime

Pi SDK Runtime 使用自己的 `ModelRegistry` 注册平台连接；Pi CLI Runtime 则把连接映射为 Pi 的 `openai` provider，并把 Base URL / API Key 只注入 Pi 子进程。

Pi 官方支持通过 `registerProvider()` 注册自定义 provider/model，也支持动态模型发现，因此这些逻辑应该继续留在 Pi Runtime，而不是平台层。

## OpenCode Runtime

OpenCode Runtime 为每个平台连接建立自己的 provider namespace，并通过 OpenCode 的运行时配置注入 Base URL、认证和模型目录。模型选择由 Runtime 将 opaque connection model id 转换成 OpenCode 的 provider/model 引用。

## DSH Runtime

DSH Runtime 通过 `llm-pi-ai` provider 路由注册平台连接，并维护自己的 provider/model 映射。平台不直接操作 DSH provider 配置。

## Claude Runtime

Claude Runtime（provider 名 `claude`）驱动**用户自己装的那个 `claude` 二进制**——平台不 import 任何 Anthropic 的包，只 spawn 一个子进程：

```
claude --print --input-format stream-json --output-format stream-json --verbose --include-partial-messages
```

**为什么不用官方 `@anthropic-ai/claude-agent-sdk`**（旧实现，已随这次清理删除）：那个包自带一个 200MB+ 的原生 Claude Code 二进制，版权是 Anthropic 的，平台**不能随包分发**；而且只有"接入时按需下载"一条路，用户装完还要等那 200MB+。改成驱动用户已经装好的 `claude` 之后是零下载、零再分发——"装了就能用"。

Runtime 很薄：Agent 工作区就是子进程的 `cwd`，`agent.md` 经 `--append-system-prompt` 追加在 Claude Code 自己的系统提示之后（**不替换**它）。Agent loop、工具、权限、上下文全部由 Claude Code 负责，平台不再实现第二套。

Claude Code 说 Anthropic 协议，所以这个 Runtime **只消费带 `anthropicBaseUrl` 的连接**（其余连接在 UI 里标为不兼容），把该地址和 `apiKey` 注入子进程的 `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY`；同时**把继承来的 `ANTHROPIC_*` 全部剥掉**（`withoutHostAnthropicEnv`），免得宿主的凭证把本智能体的请求记到别人的账上（401 看起来会像"模型不对"）。没选连接就不注入任何东西，Claude Code 用它自己存的登录。模型列表就是这些连接用**共享发现**（`discoverOpenAICompatibleModels`）得到的模型 id——和其他 Runtime 完全一致，没有 Claude 专用的模型目录，也没有内置模型表。

有一处例外必须尊重：像 CommandCode 这样的路由器，一份目录里混着各家模型，但只在 `/messages` 上服务其中一部分（DeepSeek 走 `/chat/completions`，Claude 走 `/messages`）。listing 里的 `supported_endpoints` 声明了每个模型走哪些端点，Claude Runtime 只保留声明里含 `/messages` 的（未声明的保留），免得把注定被端点拒绝的模型摆给用户——与 Codex Runtime 对 `/responses` 同构。

一"轮"就是 stdin 上的一行 `{"type":"user",...}`；同一个进程服务整个会话（多轮上下文由 Claude Code 自己保留），`send()` 只是往 stdin 追一行。协议在 `claude 2.1.263` 上实测，契约写在 `adapters/claude-cli.ts` 的 `RUNTIME_CONTRACTS`。

权限预设映射到 Claude Code 的原生模式（`engine/runtime/adapters/claude-cli.ts`）：`read-only` 没有对应档，直接从 `--disallowed-tools` 里拿掉会改机器的工具（Claude Code 没有 read-only 模式）；`workspace-write` 用 `acceptEdits`；`danger-full-access` 用 `bypassPermissions`，并且必须显式带上 `--dangerously-skip-permissions`（非交互 `-p` 下唯一真能放行的开关）。

### 装在哪：用户自己的 PATH（平台既不分发、也不代装）

`claude` 按「设置 → 运行时」里填的路径 → `RUNTIME_CLAUDE_COMMAND` → `PATH` 的顺序解析可执行文件（`engine/runtime/commands.ts`）；Windows 上 npm 全局装出来的 `claude.cmd` 垫片交给平台层 `cliInvocation` 解（`spawn(shell:false)` 直接找 `.cmd` 会 EINVAL）。

平台**不做自动安装**：扫不到就不列（目录只列本机真有的，见 `docs/详细设计/22-外部CLI运行时接入设计.md` §3.1）。桌面图标/开机自启拉起的进程 PATH 常缺 nvm 目录——那正是「设置 → 运行时」那张路径卡的用途。

旧的一次性 `claude -p` CLI 兜底保留为 **`claude-headless`**（无真实流式），默认不启用，需 `RUNTIME_PROVIDERS` 显式打开——留给"版本太老、stream-json 不可用"的机器。

## Codex Runtime

Codex Runtime（provider 名 `codex`）驱动用户本机装的 OpenAI Codex CLI。**自己 spawn，不用官方 `@openai/codex-sdk`**：那层薄封装内部就是 `spawn(codex, ["exec", "--experimental-json", …])` 再从 stdout 读 JSONL，但它那个 spawn **不带 `windowsHide`、也没有口子注入 spawn 选项**（Windows 上每轮闪黑框），而且要求 `codexPathOverride` 必须是真 `.exe`（PATH 上的 `codex.cmd` 垫片直接 spawn 会 ENOENT）。adapter 复刻它的 argv 与事件映射，把 spawn 交回平台层（`windowsHide` / 进程树 / 垫片解析）。argv 与事件字段照 SDK 的 `dist/index.js` 与 `dist/index.d.ts` 写（版本 0.156.1）。

- **能消费说 Responses API 的平台连接**：Codex 0.156 只剩 Responses 线协议（`wire_api="chat"` 已被移除），平台连接是 OpenAI 兼容的，其中一部分（DeepSeek、CommandCode 等）同时提供 `/responses` 端点。这类连接的模型按模型自报的 `supported_endpoints` 过滤出来（与 Claude Runtime 对 `/messages` 同构；未声明端点的保留——DeepSeek 的 `/models` 就不带这个字段），所以是 `connectionProtocols: ["openai"]`。选中后 adapter 把整块 `model_providers.<id>` 经 `--config` 传给 Codex，凭证只给 `env_key` 的**名字**，真正的值进子进程环境（**不落盘、不进 argv**）。模型列表里还有一个「默认（跟随 Codex 配置）」——选它不注入任何 provider，用用户自己的 Codex 登录/配置。
- **身份注入**：平台 Agent 的身份写在 `agent.md`，而 Codex 只认 `AGENTS.md`。adapter 传 `--config project_doc_fallback_filenames=["agent.md","AGENTS.md"]`，让 Codex 把 `agent.md` 当项目文档读入（实测 `codex debug prompt-input` 不加此配置时 prompt 里没有 `agent.md`，加了才出现）。
- **权限**：平台预设与 Codex 的 `--sandbox` 取值**同名**（`read-only` / `workspace-write` / `danger-full-access`），直接透传；approval 固定 `never`（平台还没有逐次询问的通道）。`pathSandbox: true`。
- **思考强度**：Codex 的 `model_reasoning_effort` 取值含 `low|medium|high|max`，与平台档位同名，直接透传。
- **跨轮靠 codex 自己的 thread**：CLI 是一次性的（没有常驻进程模式），首轮 `thread.started` 给出 `thread_id`，之后每轮 `codex exec … resume <thread_id>`，平台只发新增那一句——与 pi-sdk / dsh / claude 的对外行为一致（`sessionResume: true`）。代价：thread 落在 `~/.codex/sessions`（CLI 的默认位置；改 `CODEX_HOME` 会把用户的登录与配置一起隔离掉，所以不挪）。事件是 **item 级**（`item.started` / `item.completed`），不是逐字；`streaming: true`。

## Provider Factory

`provider-api.ts` / `provider-factory.ts` 只负责 Runtime Provider 的注册与实例化，不保存平台模型连接，也不提供 `RUNTIME_*_MODELS` 这样的平台模型目录配置。

`provider-factory.ts` 是运行时的**唯一一张表**（`factory.ts` 不再有第二个 switch）。**不写代码**加一个 provider 有两条入口，都在 `platform.ts` 装配运行时**之前**执行（早于 `loadRuntimeProfile()`，否则 profile 里不会有它）：

- `<dataRoot>/runtime/providers.json`：`{"providers":[{"name":"my-llm","command":"my-llm-cli","args":["-p"],"protocol":"process","capabilities":{...}}]}`
- 环境变量 `RUNTIME_CUSTOM_PROVIDERS`：同一份 JSON 字符串

`protocol` 决定用哪个适配器（缺省 `process`）：

| `protocol` | 适配器 | 适用 | 需要配什么 |
|---|---|---|---|
| `process`（缺省） | `ProcessRuntimeAdapter` | 给一句话、读 stdout 的一次性 CLI | `command`（`RUNTIME_<NAME>_COMMAND` 可覆盖；没配时不猜命令名，直接报不可用） |
| `acp` | `adapters/acp.ts` | **讲 ACP（JSON-RPC over stdio）的 agent**——不管它是谁、哪家写的 | `command`（+ `args`）；模型 / 思考强度由 agent 自己在会话里给出 |
| `contract` | `adapters/contract-cli.ts` | **平台不知道的 CLI**：自己有输出格式（按行 JSON 等）、不讲 ACP | `command`；调用形状与**输出流映射**由元智能体接入时探出来、写进 `contract.json` |

`acp` / `contract` 两种都不是「给一句话读 stdout」：它们带**逐块流式 + 工具事件 + 续聊 + 取消 + 权限**，声明式表达不了这个协议——但**你不需要写适配器**，只需选协议并给出命令。

契约（`common/engine/runtime/contract.ts`）里与输出有关的只有 `stream`（`framing: "text" | "jsonl"`，`rules[]` 把每条消息的字段（点路径，`@` 表示整条消息）映到平台事件 `text` / `reasoning` / `tool_started` / `tool_completed` / `final` / `error` / `session`）。它**不是**平台代码里的常量：**接入时元智能体真跑一次、抓 stdout 原样，再决定怎么映射**；写不出规则的 CLI 就用 `text` 兜底（整段 stdout 就是答案），这比一个猜错的映射安全。

Runtime 自己需要的命令、参数、能力等环境变量仍然可以保留，例如：

```bash
RUNTIME_PI_COMMAND=/path/to/pi
RUNTIME_OPENCODE_COMMAND=/path/to/opencode
RUNTIME_DSH_COMMAND=/path/to/dsh
RUNTIME_CLAUDE_COMMAND=/path/to/claude
RUNTIME_CODEX_COMMAND=/path/to/codex
# 通用 ACP 槽位：任何讲 ACP 的 agent 都可以由用户指向它（参数用 RUNTIME_ACP_ARGS='["--profile","acp"]'）
RUNTIME_ACP_COMMAND=/path/to/some-agent
```

这些变量配置的是 Runtime 本身，不是用户模型连接。

### dsh 是随包的（用户不必自己装）

`dsh` 有一个**内置副本**：`vendor/dsh/`（约 27MB 源码体积 / 6MB tar.gz 增量），由
`node common/scripts/vendor-dsh.mjs` 从「源安装」剪出来——只拷 `common/scripts/dsh-vendor-packages.txt`
那张清单（strace 追一轮真实回合得出的实际加载集 + patch-only bundle `@deepseek-ai/dsh-base`
+ 原生包 `node-addon-system*`），删映射/类型/文档/测试。`release.mjs` / `package.mjs` 每次打包都重建它，
并在 staging 后断言它真进包了（少一个目录的失败形态是「装到用户机上才发现不可用」）。

`resolveDshBin` 的顺序因此是：设置里填的路径 → PATH → DSH 桌面版落点 → **随包 `vendor/dsh`** →
本仓 `node_modules`。用户自己装了 dsh 就继续用他那份（他的配置、他的会话），随包那份只在「这台机器上
根本没有 dsh」时出场。`$DSH_HOME` 平台仍然不碰：profile 由 dsh 自己在首次启动时生成（实测：空目录也能跑通
模型 + bash 工具）。

## Agent 中使用

Agent 的 `.agent/runtime.yaml` 只保存 Runtime 偏好：

```yaml
provider: pi-sdk
model: connection:8d4...:deepseek-v4-flash
```

也可以只保存 Runtime，让 Runtime 使用自己的默认模型：

```yaml
provider: dsh
```

Base URL、API Key 等信息统一在平台 Settings 的“模型连接”中维护。

## 思考强度（Thinking Effort）

平台定义一套统一档位，Runtime 负责映射到自己的原生等级：

```text
平台档位：low | medium | high | max
默认   ：medium —— 会话总是带一个具体档位，没有"不设置"
```

映射表：

| 平台 | pi-sdk | dsh | OpenCode |
|------|--------|-----|----------|
| low | `low` | `low` | `low` |
| medium | `medium` | `medium` | `medium` |
| high | `high` | `high` | `high` |
| **max** | **`xhigh`** | **`max`** | **`max`** |

**注意 dsh 不等于 pi-sdk。** 仓库里有两个 pi-ai fork，档位名不一样：

```text
@mariozechner/pi-agent-core   pi-sdk 用   off|minimal|low|medium|high|xhigh
@earendil-works/pi-ai         dsh   用   off|minimal|low|medium|high|xhigh|max
```

dsh 的 fork 多一个 `max`。实测 dsh 的 `deepseek-official/deepseek-v4-flash` **接受 `max` 而拒绝 `xhigh`** —— 把平台 `max` 映射成 `xhigh` 发给 dsh 会直接报错。只有 OpenCode 和 dsh 的顶档同名，是巧合，不是同一套词汇。

映射函数集中在 `engine/runtime/thinking.ts`（`toPiSdkThinkingLevel` / `toOpenCodeReasoningEffort`）。**dsh 不再有映射函数**：它的四档叫法由接入时冻结的运行时契约给（`contract.thinking.levels`，见 `docs/详细设计/22-外部CLI运行时接入设计.md` §6.3），平台代码里没有"dsh 的 `max` 叫 `max`"这种句子。

平台把档位放进 `RuntimeContext.thinkingEffort`（并镜像到 `RuntimeSession.thinkingEffort`）。三个 Runtime 的接入点：

| Runtime | 接入点 |
|---------|--------|
| pi / pi-sdk | `createAgentSession({ thinkingLevel })` |
| dsh | `HarnessClient.initialize({ ..., reasoningEffort })` |
| opencode | 模型级 `options.reasoningEffort`，写进 `OPENCODE_CONFIG_CONTENT` |

要点：

- 档位是 **Session 配置**，不是 Runtime 的运行时能力。平台通过清掉 runtime session 句柄、下一轮重建来生效，Runtime **不需要**实现 `setThinkingEffort` 之类的接口。
- 档位是**建议值**：模型/provider 不支持时必须由 Runtime 或 provider 自己 clamp / 忽略。
- **总是发一个具体档位**：会话没有"默认/不设置"选项，未选择时落 `DEFAULT_THINKING_EFFORT`（`medium`）。以前"不设置"按 Runtime 解释得不一致（pi-sdk 落到 `medium`，连接模型因被声明成非推理模型而被夹到 `off`），现已取消。

已踩过的坑（接新 Runtime 时照着检查）：

```text
DSH     手工声明的模型默认没有任何推理元数据，DSH 会认为它不支持任何档位并直接拒绝
        （UNSUPPORTED_REASONING_EFFORT）。所以连接模型必须声明支持哪些档位
        （session.patch.yml 的 models[].reasoningEfforts），这是必须项不是可选项。
        内置路由的档位由 DSH 自己的 catalog 决定、不连续、SDK 也查不到，
        只能靠"试 + clamp"（见上一节）。
        别把 dsh 的档位名当成 pi-sdk 的：dsh 顶档是 max，不是 xhigh。

OpenCode 只写 options.reasoningEffort 不够：模型条目还要 reasoning: true，
        否则它被当成非推理模型，档位存下来了但不会被用。
        reasoning_options 是 catalog 专用字段，写进用户配置会被剥掉。

pi-sdk   pi-ai 会按模型能力 clamp 档位；连接模型同样要和档位一起声明 reasoning。
```

用户选了模型不支持的档位时，**Runtime 必须自己解决**，不要把问题抛回给用户，也不要把 Runtime 内部的档位名当错误抛出来。

做法是**探测 + clamp**（DSH adapter 的实现，对着真 harness 验证过）：

```text
先试用户要的档位
  ↓ 被拒（UNSUPPORTED_REASONING_EFFORT）
往上找最近的可用档位
  ↓ 上面没有
往下找最近的可用档位
  ↓ 全被拒
不发档位（模型默认），会话照常进行
```

顺序就是 dsh 自己 `clampThinkingLevel`（`@earendil-works/pi-ai`）的顺序：**先往上，再往下**。实测 `deepseek-official/deepseek-v4-flash` 认 `{low, high, max}`，用户选 `medium` 时结果是 `high` —— 往下 clamp 会给用户比他要的更弱的档位。

可用档位集合**不连续**，所以只能"逐个试"，不能算一个偏移量。SDK 协议也查不到档位列表（只有 `initialize` / `session/prompt` / `shutdown`）。

结果按 `provider:model:档位` 缓存，重建会话不会重复探测。

## 新 Runtime 的最小实现

新 Runtime 通常只需要：

1. 接收 `RuntimeContext.connections`。
2. 选择自己支持的连接。
3. 在自己的 Provider 机制中注册这些连接。
4. 实现 `listModels(connections)` 返回 `RuntimeModel[]`。
5. 在 `createSession()` 中根据 opaque model id 解析到自己的 provider/model。
6. 若支持思考强度：把 `RuntimeContext.thinkingEffort` 按上表映射到自己的原生等级；不支持就不处理（平台不要求每个 Runtime 都支持）。

平台无需增加新的 Provider 类型、模型表或连接映射逻辑。

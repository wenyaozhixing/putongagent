# 外部 CLI 运行时接入设计

> 版本：v1.2
> 状态：Draft（扫描 / 契约 / 接入的产品形态已定；`claude` / `dsh` 均已契约化——`dsh` 的模型 / 思考强度 / 权限走契约的 **`config` 通道**（§6.3），适配器里不再有任何参数形状；`codex` / `opencode` 仍是内置适配器——见 §7 现状表）
> 相关：`docs/详细设计/06-运行时详细设计.md`（运行时的通用模型）、`docs/runtime-provider-guide.md`（各 Runtime 的命令行细节）、`common/engine/runtime/contract.ts`、`docs/保留问题/06-dsh打包与接入.md`（已被本文推翻）

---

## 1. 一句话

平台**只带一个自带运行时（`pi-sdk`）**，其余运行时（`claude` / `dsh` / `codex` / `opencode`）一律**扫用户机器上已经装好的 CLI**：
扫到才显示 → 需要时点「接入」→ **由元智能体探测一次、把调用参数固化成契约** → 之后平台按 `argv = f(契约, 权限, 思考强度, 模型)` 起进程。

**平台不安装任何第三方的 SDK、插件或 profile，也不往用户自己的 `$HOME` 里写东西。**

---

## 2. 为什么这么定（四条不变量）

| # | 不变量 | 反面（被否决的做法） |
|---|---|---|
| 1 | **平台不打包任何第三方 Agent Harness / SDK** | 曾经把整棵 `@deepseek-ai/*`（242 个包 / 进包 +31MB）塞进安装包 |
| 2 | **平台不往用户体系里写东西** | 曾经往 `$DSH_HOME/profiles/proto-agent/` 落一个扩展 profile，按绝对路径引用平台自己的插件 |
| 3 | **平台代码里不写版本相关的调用参数** | 曾经把「这个 CLI 的这版接受哪些 flag」按版本硬编码在适配器里，CLI 一升级就坏 |
| 4 | **用户的密钥只进子进程环境** | 把 key 写进 `argv`（`ps` 能看见）、或落到磁盘上的配置文件里 |

理由不是洁癖：**版本耦合的维护成本落错了地方**。用户装的是他自己的 CLI、他自己的版本组合；平台一旦 pin 住 SDK 版本，就是在替全世界维护一个版本矩阵。把「怎么调用这个 CLI」交给**探测 + 契约**，平台就只剩「照契约拼 argv」这一件事。

---

## 3. 产品形态：扫描 → 接入 → 契约 → 拼参数

```text
启动 / 打开设置页
      ↓
扫描：进程 PATH（+ 平台自己 node_modules）里有没有这个二进制
      ↓
扫到的运行时才列出（没扫到 = 这台机器上没有，不占位、不给填写框）
      ↓
状态三态：不可用 / 未接入（在，但平台还不知道怎么调用它）/ 可用
      ↓
「未接入」的行上出现「接入」按钮
      ↓
元智能体跑一次探测（--version / --help / 公开的 dump 入口），组装参数
      ↓
固化成契约（cliVersion + 参数形状），写进平台数据目录
      ↓
之后每轮：平台 argv = f(契约, 权限预设, 思考强度, 模型)
```

四条硬约束：

1. **扫到才显示**。设置页不再有「没装也先占一行、等你填绝对路径」的卡片——那是「平台预先知道有哪些运行时」时代的产物。运行时不在这里写、而是扫出来的。
2. **扫描不阻塞界面**。探测要起子进程问 `--version`、列模型（最慢的一个要几秒），所以探测是**并行发起、各自回来**，设置页只负责渲染；扫的过程中界面照常可用，只多一行「正在探测运行时…」。
3. **CLI 换版本 → 契约变 stale → 重新出现接入按钮**（`contract.state`：`missing` / `stale` / `invalid` / `ready`，见 `contract.ts`）。用户自己选择什么时候重新探测，平台不静默改行为。
4. **不可用时不劝装**。没扫到的运行时安静地不出现；启动环境 PATH 缺 nvm 目录（桌面图标 / 开机自启拉起）时，用 `RUNTIME_<名字>_COMMAND` 兜底，不用改启动脚本。

### 3.1 唯一例外：平台自己能装的那一行（`install`）

`claude-acp` 是驱动层（`@agentclientprotocol/claude-agent-acp`），跑的是用户自己装的 `claude` CLI。它**不随包分发**，但可以由平台在用户点「接入」时 npm 装进数据目录（`runtime/deps/`）。于是目录里有一类特殊条目：`install` 有值（`RuntimeSummaryEntry.install`）。

`install` 有值**不等于该列**。判据只有一条：**平台自己补得上吗？**

| `install.state` | 含义 | 目录里 |
|---|---|---|
| `available` / `installing` / `failed` | 前置条件齐（`claude` 与 `npm` 都找得到），只是还没装 / 正在装 / 上次装挂了一次 | **列**（`failed` 也列：那行写着「接入失败」+ 原因，点一下重试就能好，属于用户能自救的） |
| `blocked` | 前置条件不在：本机没有它驱动的 `claude`，或根本没有 `npm`（`blockedBy.missing` 写明缺哪个） | **不列** |

为什么 `blocked` 不列（0.1.42 → 0.1.43 的修正）：这一行在 win11 精简包上的实际样子是「需先装 claude」——**点不得、也不告诉你去哪装**。它描述的其实不是「运行时可用性」（这台机器上根本没有这个运行时），而是「你还缺一个前置 CLI」，那是**另一件事**：自己装 `claude`、或在「设置 → 运行时」填它的绝对路径。把它摆进运行时列表，只会让用户以为平台承诺了一个它补不上的能力。

反过来，`available` 的行必须列：它的「接入」是「点了就下载」，是**平台自己能做完**的动作；藏掉它等于把入口一起藏了。

所以「扫到才显示」（不变量 1）与「按需安装的行」并不矛盾：

- 已装（`healthy`）→ 列。
- 扫不到但**平台补齐得到**（`install.state ≠ blocked`）→ 列，行上写「未接入」，按钮是「接入」。
- 扫不到且**平台也补不上**（`blocked`）→ 不列。

`POST /api/runtime/:name/install` 保留 `blocked` 回执（前置条件在页面打开后被撤掉时照样能回答为什么），界面那一态只是兜底，正常情况下用户看不到它。

---

## 4. 契约：平台唯一需要固化的东西

契约回答一个问题：**这台机器上这个版本的 CLI，我得用什么样的参数起它？**

- **探测者**：元智能体（不是平台代码）。它看 `--version`、看 `--help`、看公开的 dump 入口，把「模型怎么传、权限怎么传、思考强度怎么传、身份（`agent.md`）怎么传、事件流长什么样」问清楚。
- **固化形式**：一份记录 `cliVersion` + 参数形状的 JSON（`contract.ts`）。
- **平台侧**：只按契约拼 argv / 拼配置文件。**平台代码里没有「dsh 0.2 要加 `--foo`」这类句子。**
- **失效**：CLI 升级后契约对不上新版，状态变 `stale`，界面提示「契约记的是 X，这台机器上是 Y」，等用户点「重新接入」。

`claude` 是第一个走完这条路的运行时（`RUNTIME_CONTRACTS`，`adapters/claude-cli.ts`）；`dsh` 的参数形状见 §5——**参数通道**（`--patch`）与**事件通道**（`--json`）都取自 dsh 自己的公开接口，不是平台猜的。

---

## 5. 案例：dsh —— 从「SDK + 插件」改成「CLI + patch」

### 5.1 改造前（已删除）

- 平台 `package.json` 直接依赖 8 个 `@deepseek-ai/*` 包，其中 `dsh-sdk-client` 把 `@deepseek-ai/dsh` **精确锁死**（无 caret）。
- 平台往用户 `$DSH_HOME` 写一个 `proto-agent` 扩展 profile（`common/dsh-extension/`、`provision-dsh.mjs`），用绝对路径引用平台自己的插件，才拿得到逐字实时帧。
- 平台还替 dsh 指定 `DSH_HOME=<dataRoot>/dsh`（`server.mjs` / `main.ts` / `platform.ts` / 桌面壳四处都设），把 dsh 自己的配置层整个隔开。
- 结论：违反 §2 的第 1、2 条不变量，且把「dsh 的版本矩阵」变成了平台的维护责任。

### 5.2 改造后（现在）

```bash
# 实际命令行 = 契约的 argv（invoke.args 里的 {{config}} 位置 + session.flag + invoke.taskArg）
dsh --profile headless --patch <session.patch.yml> --json [--session-id <id>] -
```

**这条形状不写在平台代码里**：`--json` / `--session-id` / `-` / `--patch` 全部来自 `<runtimeRoot>/dsh/contract.json`
（接入时由元智能体探 `--version` / `--help` 冻结），适配器只消费契约。装的是更老的一版、或 dsh 以后换了开
关时，平台不猜也不提醒「去升级」——**换版本是用户自己的事**，平台能确定的是「契约是按哪一版冻的」：
`cliVersion` 对不上就标 `stale`，失败信息末尾附一句「参数可能已经变了，去点重新接入」（`contractVersionNote`）。

那条路对 dsh 尤其必要：它的模型 / 思考强度 / 权限**不在命令行上**，而在插件配置层（`--patch` 那份 YAML），
所以参数形状里最大的一块恰恰是「那份文档怎么写」——那是跟 dsh 版本走的事实，同样由接入冻结（§6.3）。

| 事项 | 做法 | 为什么 |
|---|---|---|
| 起谁 | **用户自己装的 `dsh`**（设置 → `RUNTIME_DSH_COMMAND` → PATH → 平台 node_modules，Windows 走 `.cmd` 垫片解析出 `lib/bin.js`） | 平台不带 dsh |
| 任务怎么传 | **stdin**（末端 `-`，由契约的 `invoke.taskArg` 给出），不进 argv | 长 prompt / 特殊字符不进 `ps` |
| 参数从哪来 | **契约**（`$` 基础参数、`--patch`、`--session-id`、权限档、四档思考强度全在里面）。适配器只负责事件流解读与模型目录 | 平台代码里没有版本相关的参数知识（§2 不变量 3） |
| 参数顺序 | **也是契约的事**：dsh 的 `--patch` 属于启动层，写在 app 层的 `--json` 之后会被它自己的参数解析以 `unknown option '--patch'` 拒掉（2026-10 真机撞到）。所以契约用 `invoke.args` 里的 `{{config}}` 把路径的位置钉住（`["--profile","headless","--patch","{{config}}","--json"]`），而不是由平台按"通常放哪儿都行"去插 | 层的划分是那个 CLI 的事实，不该由平台猜 |
| 参数怎么传 | **每会话一份 `session.patch.yml`**，由契约的 `config` 片段渲染（`{{permission}}` / `{{routeId}}` / `{{model}}` / `{{thinking}}` …），走 dsh 自己的 `--patch`（公开 overlay 入口，`--dump-config` 可验证） | dsh 的 `headless` profile 没有 `--model` / `--permission` 这类 flag，模型与权限本来就活在插件配置层 |
| 事件怎么读 | `--json` 的**换行分隔 JSON**：`session` → `status(turn_start/step_start/step_end)` → `thinking` → `text` → `tool_call` / `tool_result` → `status(turn_end)` → `final` | dsh 自带的稳定流；stderr 的 `dsh: reasoning:` 只是诊断，不解析 |
| 跨轮 | 首轮 `session` 事件拿到 dsh 自己的 `sessionId`，之后 `--session-id <id>` 续；**要求同一 `cwd`** | 用 dsh 的会话，不另造一套 |
| 模型 | `connection:<id>:<model>` → 契约里 `when: "connection"` 那组片段声明一条 `llm-pi-ai` 路由（`routeId` 模板 `dsh-connection-{{connectionId}}`）；`<provider>/<model>` → `when: "cli"` 那组 | 平台只存连接，路由怎么建、叫什么名字由 dsh 的配置层决定 |
| 权限 | `when: "always"` 的 `permission` 行（`@deepseek-ai/dsh-permission-presets`）写 `defaultPreset: "{{permission}}"`，三档权限的 `args` 都是空的（它没有命令行开关） | 透传平台预设，不自己实现一套 |
| 身份 | `when: "always"` 的 `agent-instructions` 行，`instructionFileCandidates: ["agent.md", "AGENTS.md", "CLAUDE.md"]` | 工作区根就是 `agent.md`，dsh 自己读 |
| 密钥 | **只进子进程环境**（`OPENAI_API_KEY`，由契约的 `config.secrets` 指定），文档里只写环境变量名 | `ps` / 磁盘上都看不见 |
| 环境 | **不设 `DSH_HOME`**：用用户自己那个 dsh 的 home（`~/.dsh`，除非用户自己设了 `DSH_HOME`） | 隔离到 `<dataRoot>/dsh` 是「平台自带 dsh + 往里面装 profile」时代的做法：那份 home 里没有用户的 dsh 凭证与插件（`.credentials.yaml` / `llm-deepseek/`），选 dsh 自己的路由就会 `MISSING_CREDENTIAL`；而平台已经不再写 profile，隔离也就没有好处 |
| 取消 | `abort()` 杀掉**进程树**（每轮一个进程） | Windows 上不留孤儿 |
| 超时 | `DEFAULT_DSH_TURN_TIMEOUT_SECONDS = 1800`，超时按 `timeout` 结算（不是 canceled） | 长任务合理，但别挂死 |
| 失败信号 | `turn_end.reason.kind !== "completed"` → `agent_error`；进程非 0 退出 → `agent_error` 并带 stderr 尾巴 | dsh 的失败仍可能带一个（空的）`final`，只看 `final` 会误判成功 |

能力声明**如实**：`streaming: true` 但只是**步级**（`text` / `thinking` 是整块提交，不是逐 token）、`cancel: true`、`permissions: true`、`pathSandbox: true`。

### 5.3 改造后：顺带消失的东西

- `common/dsh-extension/`、`provision-dsh.mjs`、桌面壳里的 `provisionDshExtension`、安装脚本里那一步调用；
- 四处 `DSH_HOME=<dataRoot>/dsh` 赋值（`server.mjs` / `main.ts` / `platform.ts` / `desktop/main.ts`）与 `resolveDshHome`；
- 设置页「诊断」里的「DSH 扩展安装日志」（`<dataDir>/provision.log` 不会再出现）；
- 精简包构建脚本里那份 `@deepseek-ai/*` 拷贝与 184KB 白名单。

### 5.4 为什么不用另外两条路

| 备选 | 否决理由 |
|---|---|
| 官方 SDK client（旧做法） | 见 5.1：锁版本 + 往用户体系写 profile |
| `@deepseek-ai/dsh-acp-app`（ACP，`--profile acp`） | 要多装一个包（`dsh-acp-app`）才有一个 JSON-RPC 入口；`headless` 的 `--json` 流**本来就在**，不需要额外依赖 |

> 这里否决的只是「**用 ACP 当 dsh 的默认通道**」，不是「支持 ACP」。2026-10 平台补上了通用的 ACP 通道（§6.1）：
> 那个槽位对**任何**讲 ACP 的 agent 都开（包括用户自己 `dsh --profile acp`）——**dsh 自己走哪条路不变**。

验证方式：`common/tests/runtime-dsh-cli.test.ts` 用一个假 `dsh` 复刻真实事件流，断言调用形状全部来自契约（`--profile headless --json --patch <file> -`）、任务只走 stdin、跨轮带 `--session-id`、配置文档里的权限 / 模型 / 身份行与占位符填值、密钥只进子进程环境、失败与取消的结算，以及**安装与版本状态**（没装 / 装了没接入 / 高版本 / 低版本 / 装了又卸了 → `healthCheck` 与 `contract.state` 的分别答案）。

> 一个真实撞见过的坑：“不设 `DSH_HOME`”只做到一半没用——**平台进程自己**要是被外部设了 `DSH_HOME`（改造前四处赋值的那个值就会留在服务进程里），子进程会原样继承，于是走的是平台那份没有用户凭证的 home，报 `no API key for provider route "deepseek-official"`。所以这四处赋值必须一并删掉，而不是只不在子进程里覆盖。

---

## 6. 三条接入通道：任意 CLI 都能接，不用改平台代码

§3 的产品形态（扫描 → 接入 → 契约）回答的是「平台怎么知道该用哪些参数」。但还有一个更前置的问题：
**用户拿着一个平台从没听说过的 CLI 工具，能不能接进来？** 能，而且只有三种情况：

| 通道 | 什么时候用 | 谁定义调用形状 | 平台要做什么 |
|---|---|---|---|
| **内置 / 专用适配器** | 平台自带的运行时（`pi-sdk`），或某工具自有公开入口最省事时（`dsh` 的 `--patch` + `--json`；**参数形状照样由契约给**，见 §6.3） | 契约（平台只写一段事件流解读） | 每个运行时写一段（平台自己维护） |
| **ACP** | **对方讲 ACP**（JSON-RPC over stdin/stdout）——不管它是谁、哪家写的 | **协议本身**（双方按 schema 通信） | 平台带一个 ACP client（`adapters/acp.ts`），**零适配器** |
| **契约 CLI** | 对方有自己的输出格式（按行 JSON 等），且不打算讲 ACP | **元智能体接入时探一次**，冻结成 `contract.json` | 平台带一个通用适配器（`adapters/contract-cli.ts`），**零适配器** |

后两条就是「用户指定一个平台不知道的 agent 工具」的答案：**要么它讲 ACP（我们用协议接），要么它不讲（我们探一次、把形状冻结成数据，通用适配器按数据跑）**。两种都不需要在平台源码里为它写代码。

### 6.1 ACP 通道（任意讲 ACP 的 agent）

`common/engine/runtime/adapters/acp.ts`——约 400 行，**手写的 JSON-RPC 编解码**，不引 `@agentclientprotocol/sdk`：
接入外部 CLI 的原则是「不往用户环境里塞东西」，那也包括不为 100 行编解码多带一个包。

```text
platform                          agent (用户的 CLI)
   |  initialize  ────────────────▶  protocolVersion / capabilities
   |  session/new | session/load ─▶  sessionId + configOptions
   |  session/set_config_option ─▶  模型 / 思考强度（它认识的选项）
   |  session/prompt ─────────────▶  { stopReason }
   |                              ◀── session/update（通知流）
   ◀── session/request_permission / fs/read_text_file / fs/write_text_file（反向请求）
   |  session/cancel ─────────────▶
```

平台用到的方法就是 ACP 要求所有 agent 都实现的那几个（`session/new` / `session/prompt` / `session/cancel` / `session/update`），
其余全是可选能力，**声明了才用**：

| 事项 | 做法 | 为什么 |
|---|---|---|
| 会话 | `session/new` 拿 `sessionId`；进程还在就复用，进程没了且 agent 声明 `loadSession` 才发 `session/load` | 不声明 `loadSession` 的 agent（如 dsh 的 ACP 入口）老实新开一段，**不硬发一个它不认的方法** |
| 事件 | `session/update` 的 `agent_message_chunk` / `agent_thought_chunk` / `tool_call` / `tool_call_update` → 平台统一事件；其余（`usage_update` / `plan` / `available_commands_update`…）安静忽略 | 忽略不是错误；把不认识的通知当失败会让正常工作的一轮直接崩掉 |
| 权限 | `session/request_permission` → 按 session 档位在 **agent 自己给的选项**里挑：`danger-full-access`→`allow_always`，`workspace-write`→`allow_once`，`read-only`→`reject_once`；挑不到就 `cancelled` | 让 agent 知道这条路走不通，比替它猜一个「最接近的」安全 |
| 文件 | `fs/read_text_file` / `fs/write_text_file` 直接代做（支持 `line`/`limit`） | 声明了这两个 client capability，就得真的会做 |
| 身份 | `session/new` 里带 `systemPrompt`（`agent.md`，**仅当 agent 声明 `sessionCapabilities.systemPrompt`**）；否则把 `agent.md` 搭在**首轮提示**前面发一次 | ACP 里身份是 client 的责任。首轮前缀是不依赖 agent 认某个文件名的唯一通用注入点，且不每轮重发 |
| 模型 / 思考强度 | agent 在 `session/new` 里给 `configOptions`：`category === "model"`（或 id/名字就叫 model）的那项按 value/名字对上，支持分组、支持 `厂商/模型` 取末段；思考强度找 id / 名字 / `category` 含 `effort`/`reasoning`/`thinking`/`thought` 的那项（真机的 `category` 是 `thought_level`），**value 全等才设**（平台有 `medium`、agent 只有 `off/low/high/max` 就不设）。**每轮对齐一次**（会话中途换模型下一轮就生效），已经是目标值的**不**重设——读 agent 返回的 `currentValue` 判断 | 选项是 agent 说的，平台只做翻译：对不上就让它用默认值，**硬塞一个最接近的**比不设更糟 |
| 停止原因 | `end_turn`/`max_tokens`/`max_turn_requests` → 成功；`refusal` → 失败（带正文）；`cancelled` → `run_cancelled` | 取消和失败不能混：`run_cancelled` 是用户终止，`agent_error` 是坏了 |
| 超时 / 取消 | 看门狗覆盖 `initialize` → `session/prompt` 全程（超时杀进程树、按失败结算）；`abort()` 先发 `session/cancel` 再立刻结算 | agent 卡在握手阶段同样要能超时 |
| 长驻 | 进程在会话期间常驻（多轮不重启），空闲 1h 回收；下次说话再起（声明了 `loadSession` 还能续上） | ACP 是长驻服务模型，每轮重起既慢又丢上下文 |

能力声明如实：`streaming: true`（真逐块，`agent_message_chunk` 本来就是流）、`cancel: true`、`permissions: true`、`sessionResume: true`、`pathSandbox: true`。
`listModels()` 返回空：ACP 的模型列表要**先有会话**才有（`configOptions`），不编一个。

**怎么配上**（两条路，都不用改代码）：

```bash
# 1) 内置槽位：平台里固定叫 acp，命令来自「设置 → 运行时」或启动变量
RUNTIME_ACP_COMMAND=/usr/local/bin/some-agent   # RUNTIME_ACP_ARGS='["--stdio"]' 传参数
```

```json
// 2) 声明式注册（runtime/providers.json 或 RUNTIME_CUSTOM_PROVIDERS）：一个槽位对多个 agent
{ "providers": [ { "name": "gemini", "command": "gemini", "args": ["--experimental-acp"], "protocol": "acp" } ] }
```

没配命令时 `healthCheck` 就报不可用（设置页给一个填写框），**平台从不猜一个可能不存在的命令名**。

真实校验：拿 **dsh 自己的 ACP 入口**跑通了完整握手 + 一轮真实对话（`dsh --profile acp`：`initialize` → `session/new`（带 `configOptions`：model / reasoning_effort）→ `session/prompt` → `agent_thought_chunk` + `agent_message_chunk` → `stopReason: end_turn`，0.9s），
以及用**我们自己的适配器**跑完整轮（`common/tests/runtime-acp-live.test.ts`，`ACP_LIVE=1 npx vitest run` 显式开启：它要真装 `dsh` + 有可用凭证，所以不进默认套件）：返回 `收到`、通知映射成 `message_delta`、第二轮走同一长驻进程、会话中途换模型 / 思考强度真的落到 agent 上（`acpAppliedConfig` 非空）。

真机也能发现假 agent 发现不了的事：dsh 的 `reasoning_effort` 选项 `category` 是 `thought_level`（不是 `model`），所以“按 `category` 认思考强度”是错的——这就是 §6.1 表里那行**只按 id / 名字判断**的起因；另外它真接受会话中途 `session/set_config_option`，所以这项平台改成**每轮对齐一次**（已经是目标值的不重设，平时零开销）。

### 6.2 契约 CLI 通道（有自己的输出格式的 CLI）

`common/engine/runtime/adapters/contract-cli.ts`——**每轮一个进程**，参数与输出映射全部来自契约：

```jsonc
{
  "runtime": "mycli", "cliVersion": "1.0.0", "derivedBy": "meta-agent", "derivedAt": "…",
  "invoke": { "args": ["--json"], "task": "stdin" },       // task: argv（带 {task} 占位）或 stdin
  "session": { "flag": "--session-id" },                     // 跨轮：CLI 吐 id 就用它的，不吐就用平台自己的对话 id
  "stream": {                                                 // ← 输出协议：**由接入时探测，不在平台代码里**
    "framing": "jsonl",                                       //   text（全文即答案）| jsonl（按行 JSON）
    "rules": [
      { "event": "text",   "when": [{ "path": "type", "equals": "text" }],  "from": { "text": "text" } },
      { "event": "tool_started", "when": [{ "path": "type", "equals": "tool_call" }], "from": { "tool": "tool", "callId": "callId", "input": "input" } },
      { "event": "final",  "when": [{ "path": "type", "equals": "final" }], "from": { "text": "text" } },
      { "event": "error",  "when": [{ "path": "type", "equals": "error" }], "from": { "message": "message" } }
    ]
  },
  "systemPrompt": { "flag": "--append-system-prompt" },
  "model": { "flag": "--model" },
  "thinking": { "flag": "--effort", "levels": { "low": "low", "high": "high", "max": "max" } },
  "permissions": { "read-only": { "args": ["--deny-write"] }, "danger-full-access": { "args": ["--dangerous"], "escalates": true } }
}
```

- 输出协议（`stream`）是契约里**唯一不由平台代码定义**的部分：接入时元智能体真的跑一次、抓 stdout 原样，再决定 `framing` 与 `rules`。**写错的映射比没有映射更糟**——所以「`text` framing 且没有规则」是个合法且安全的兜底：整段 stdout 就是答案。
- 契约在**每轮开始时重读**：接入后不用重启平台就能生效。
- 没接入 / 契约坏了时，错误信息要说清「缺哪个文件、去哪儿点接入、让谁去探测」，不报裸的 `contract missing`（同 `claude`）。

验证方式：`common/tests/runtime-contract-cli.test.ts` 用一个假 CLI 复刻契约描述的按行 JSON 流，断言 argv 拼装（身份 / 模型 / 思考档 / 权限档）、任务只走 stdin、跨轮带会话 id、`error` 事件与退出码的结算、`text` framing 兜底、未接入时的提示、取消。

### 6.3 `config` 通道：参数吃**一份文档**，而不只是个开关

§6.2 的契约管的是「参数就是 argv 上的开关」的 CLI。而有一类 CLI（`dsh` / `opencode` / `codex` 的某些面）
的命令行上根本没有 `--model` / `--permission`：它们的模型、权限、身份都在**插件配置层**，得先给它一份配置
文档（一个文件、或一个环境变量）。所以契约里还有一层：

```jsonc
"config": {
  "kind": "file",                        // file：写一份文件，用 flag 把路径交给它（dsh 的 --patch）
  "flag": "--patch",                    // env：写进一个环境变量（opencode 的 OPENCODE_CONFIG_CONTENT）
  "format": "yaml",                     // yaml | json；file 是文件名（不含扩展名）
  "routeId": "dsh-connection-{{connectionId}}",   // 要按“路由名”引用供应商时，指引名字起法的模板
  "secrets": { "OPENAI_API_KEY": "{{apiKey}}" },   // 密钥注入哪些环境变量（只在这里）
  "fragments": [
    { "when": "always",     "value": { "<权限默认档 / 身份文件的找法这类永远要写的行>" } },
    { "when": "connection", "value": { "<模型来自平台连接时写的行>" } },
    { "when": "cli",        "value": { "<模型是 CLI 自带路由时写的行>" } }
  ]
}
```

- **片段按“这一轮的模型是哪来的”选取**：平台连接 → `connection` 那组；CLI 自带路由 → `cli` 那组；都不
  是（跟着 CLI 自己的默认配置）→ 只有 `always` 那组。所以「运行时默认模型」下 dsh 的 `agent-default-model`
  行自然消失——**不是被代码特判掉的，而是本来就没东西可写**。
- **叠法**：数组拼起来，对象深合并，标量后者覆盖前者。
- **占位符**是会话取值进文档的唯一通道（`{{model}}` / `{{provider}}` / `{{connectionId}}` / `{{routeId}}` /
  `{{baseUrl}}` / `{{permission}}` / `{{thinking}}` / `{{contextWindow}}` / `{{maxOutputTokens}}` / `{{modelInput}}`）。
  与各适配器“没选就不发”的口径一致：**某个占位符这一轮没有取值时，承载它的那个键整个不写**（对象键
  也一样）——空字符串在多数 CLI 里是“显式设成空”，含义完全不同。
- **密钥**只走 `secrets`，只进子进程环境：不进 argv、不落盘（§2 不变量 4）。
- **写错占位符名字会整份契约作废**：拼出一个空串不会当场报错，只会变成每一轮都失败、且看不出原因的参数。

`dsh` 是第一个用它的运行时：断在它适配器里那段「怎么拼 `--patch` 文档」全部搬到了契约里（§5.2），
适配器只剩两件平台侧的事——**事件流解读**（`ProviderFactory.outputMappingInAdapter`，随平台版本走、有测试
守着，所以接入指令里不让元智能体重写一份 `stream`）与**模型目录**。

验证方式：`common/tests/runtime-contract.test.ts` 的 `config 通道` 那几组：片段选取 / 叠法、占位符取值与
**整键丢掉**、键上的占位符（dsh 的 provider 映射就是按路由名起的键）、`kind: env`、密钥不进文档，以及
形状校验（错占位符 / `file` 缺 `flag` / `env` 缺变量名 / 空片段 / 带路径的文件名）。

---

## 7. 现状表（2026-10）

| Runtime | 接入形态 | 参数通道 | 平台依赖第三方 SDK？ | 写用户体系？ | 契约化 |
|---|---|---|---|---|---|
| `pi-sdk`（默认，自带） | 进程内 Pi SDK | 进程内 API | 是（平台自带的那个运行时） | 否 | 不适用 |
| `claude` | spawn 用户自己的 `claude` | `--append-system-prompt` / env | 否 | 否 | ✅ 已完成 |
| `dsh` | spawn 用户自己的 `dsh` | 契约的 `config` 通道 → 每会话 `session.patch.yml`（`--patch`） | 否 | 否 | ✅ 已完成（参数形状全在契约里；适配器只管 `--json` 事件流与模型目录） |
| `codex` | spawn 用户自己的 `codex` | `--config` + `model_providers.<id>` | 否 | 否 | ⚠️ 参数形状仍写在适配器里 |
| `opencode` | spawn 用户自己的 `opencode serve` | `OPENCODE_CONFIG_CONTENT` | 否 | 否 | ⚠️ 同上 |
| `acp`（通用槽位） | spawn 用户配的任意 ACP agent | `initialize` / `session/new` / `session/prompt`（协议） | 否 | 否 | 不适用（形状由协议定义） |
| 任意 CLI（声明式注册） | `protocol: "contract"` 走契约通用适配器，`protocol: "process"` 走一次性文本适配器 | 契约 / argv | 否 | 否 | ✅ 接入时探测并固化 |

**共同点**：只有 `pi-sdk` 是平台自带的；其余四个都是「扫用户本机、装了才出现」。**四个都不再依赖任何第三方 Agent SDK，也都不往 `$HOME` 里写东西。**

**扫描与接入状态是两件事**（`runtime.ts` 的 `RuntimeSummaryEntry`）：`healthy` 回答“二进制在不在、跑不跑
得起来”，`contract` 回答“平台知不知道该怎么调用它”。所以「装了又卸了」的答案就是 `healthy` 立即变 false
（**不缓存**）、而 `contract` 照旧说“契约本身是好的”（§3 的三态）。第三个字段 `install` 回答的是另一个
问题——“平台能不能自己把它装上”；它**不**构成进目录的理由，除非是真的能装（§3.1）。

**差距**：`codex` / `opencode` 的 argv / patch 形状仍写在各自适配器里（`capabilities()` 的声明已经是运行时探测，但参数形状还没走「元智能体探测 → 固化」）。`opencode` 已经只差一层：它的 `OPENCODE_CONFIG_CONTENT` 正对 `config` 通道的 `kind: "env"`。

---

## 8. 打包与体积（结论）

- 平台依赖里删掉 8 个 `@deepseek-ai/*`，`npm prune` 一条即可清干净（`release.mjs` / `package.mjs` 不再维护 `keep` 名单）。
- 精简包（Windows `--lite`）只列**两个内置运行时**：`pi-sdk` 与随包 `dsh`（`vendor/dsh`）；其余 CLI 运行时不列。完整包除这两个之外照常扫用户装的 CLI。
- 附带收益：`common/dsh-extension/`、`provision-dsh.mjs`、`$DSH_HOME` 里的 `provision.log` 一并消失——设置页「诊断」里那行「DSH 扩展安装日志」也删掉了（列一个永远不存在的文件只是在制造疑问）。

# Runtime Activation — 运行时怎么变成「可用」

> 置信度：高（每条都有本机实测/代码位置支撑）| 来源：`common/engine/runtime/` + `common/server/routes/runtime.ts` + `common/server/runtime-install.ts` | 最后更新：2026-10

## 一句话

**可用性不是开关，是探测结果。** 平台每次列运行时都现场调该运行时的 `healthCheck()`（多数是 `<cmd> --version`）——装了就 `healthy: true`，否则 `false`。所谓「接入」= 让健康检查通过的那件事成立，而这件事有**三种截然不同的做法**。

## 三条接入通道（别用错）

| 通道 | 适用 | 谁执行 | 接口 / 落点 | 需要重启平台 |
|---|---|---|---|---|
| 按需安装 | `claude-acp`（唯一声明了 `install` 的运行时） | 平台 | `POST /api/runtime/:name/install` → `<runtimeRoot>/deps/<dir>` | **否**（命令每次现查） |
| 契约接入 | `claude` / `dsh`（`contractDriven`） | 元智能体（平台开一条会话） | `POST /api/runtime/:name/activate` → `<runtimeRoot>/<name>/contract.json` | 否（契约即读即用） |
| 路径卡 | 任何 PATH 里扫不到的 CLI | 人 | 「设置 → 运行时」→ `runtime/runtime-commands.json` | **是**（下次启动生效） |

### 为什么契约接入要交给元智能体

平台代码里**没有任何跟 CLI 版本相关的参数知识**：参数怎么拼（非交互、任务走 stdin、模型、思考强度、权限档、续会话）取决于那个 CLI 的实际版本。所以平台把「探一次」这件事派给元智能体：探 `--version` → 读 `--help` → **真跑一次抓 stdout** → 写契约。此后平台只读契约。

- 前置硬条件：**必须已经 `healthy`**。没装就探不到版本，写出来的契约只能是猜的——而"猜"正是契约要消灭的东西（接口直接 409）。
- 契约会话用平台**默认运行时**跑（若默认就是它，退到 `pi-sdk`），权限 `danger-full-access`（要写 `runtimeRoot`，在元智能体工作区之外）。
- `dsh` 标了 `outputMappingInAdapter`：输出解读已在专用适配器里，契约只回答参数怎么拼，不写 `stream` 规则。

### 为什么 `claude-acp` 是「按需安装」而不是预装

- 包是 `@agentclientprotocol/claude-agent-acp@0.93.0`，解压后 **~70MB**；它的可选依赖里还带着 Anthropic 255MB 的平台专用 CLI（`--omit=optional` 装，再用 `CLAUDE_CODE_EXECUTABLE` 指回用户已装的 `claude`）。
- 预装 = 为一个大多数人用不到的通道在每台机器上付体积；塞进安装包还涉及 Anthropic「All rights reserved」的授权问题。
- 所以：安装包里没有它，`install.state: "available"` 只是"可以装"，**`healthy` 才是"装没装"的唯一判据**。
- 安装是后台任务（202 + 轮询），退出码 0 还会再确认 `node_modules/.bin/<bin>` 存在，失败原因回传 `install.state: "failed"` 的 `error`。

## 运行时按「家人」合并

`claude` / `claude-acp` 驱动的是**同一个用户装好的 CLI**，区别只是平台跟它说话的协议（契约 CLI vs ACP）。让用户看到四条近似选项是在要求他理解平台内部实现，所以目录合并成一行：

```text
claude family:  claude-acp (preferred)  ←→  claude  (旁路，老会话仍绑定)
dsh    family:  dsh-acp    (preferred)  ←→  dsh
```

- `preferred` 判据：能力更全（ACP 能把模型/思考强度下发到会话），且提示词不进 argv（ACP 走首轮前缀，CLI 走 `--append-system-prompt-file`）。
- 合并条目的名字、能力位、模型列表、安装状态都取自 preferred；其余通道只出现在 `channels` 里，用于"认回老会话"和「用 CLI」旁路。
- 默认通道跑不起来但兄弟通道健康时，该行**仍然列出**（给旁路），不会整行消失。

## 模型能力：两条通道的真实差异

| 运行时 | `connectionModels` | 模型下拉 | 机制 |
|---|---|---|---|
| `claude-acp` / `claude` | `false` | 只有「运行时默认模型」 | 平台不传 `--model`，也不塞连接模型 |
| `dsh-acp` | `true` | 默认 + 平台连接模型 + dsh 自有路由模型 | ACP `session/set_config_option` 下发 |
| `pi-sdk` | `true`（openai+anthropic） | 连接的模型 | 平台内 SDK 直连连接 |
| `opencode` | — | 自己的模型清单 | CLI 自身的 provider 配置 |

### 为什么 Claude 不能指定平台连接模型（这是设计，不是缺陷）

实测（假 `/v1/messages` 抓包，claude 2.1.263，同一端点同一提示）：

| 传法 | 请求里的 `model` | system 提示 | 缓存表现 |
|---|---|---|---|
| `--model claude-sonnet-4-6` | 原生名 | ~28,110 字符 | 命中 90%+ |
| `--model deepseek-chat` | 第三方 id | **~6,367 字符** | 命中掉到个位数 |
| `--settings '{"model":"deepseek-chat"}'` | 第三方 id | 6,367（同一装配） | 同上 |
| `ANTHROPIC_MODEL=…` / `ANTHROPIC_DEFAULT_SONNET_MODEL=…` | 第三方 id | 同上 | 同上 |

只要最终模型名不在 Claude Code 的目录里，它就把 system 提示砍掉 ~77%、把上下文挪进 messages —— 这是**上游按模型名做的装配决定**，换入口（`--settings` / 环境变量）绕不过去。

所以正确做法是**网关映射**：CLI 照常发原生名，由代理/网关翻译成目标模型。这样同时拿到「上游正确模型 + 全量装配 + 高缓存命中」。

### dsh 为什么能选到平台连接模型

dsh 的模型只来自它自己 profile 里声明的路由（`llm-pi-ai.providers`），没有"共用平台连接"的概念。平台的做法：

1. 把每个**协议兼容**的连接渲染成 dsh 的一条路由（`connection-<合法化连接 id>`）：有 OpenAI 兼容 `baseUrl` → `openai-completions`，只有 `anthropicBaseUrl` → `anthropic-messages`，两者都没有则不接。
2. 路由的模型清单 = 端点 `/models` 报的 + 用户手写 id；都空则该连接不生成路由（不出现"能选但不能用"的模型）。
3. 覆盖层写进 `<runtimeRoot>/dsh-acp/connections.yml`（0600，**不含密钥**），以 `dsh --profile acp --patch <file>` 注入。
4. 密钥只经**子进程环境** `PROTO_DSH_CONN_<ID>_KEY` 传递（dsh 的凭据查找顺序：启动环境 → 存储文件 → `.env`，启动环境优先）。
5. 模型 id 直接用 dsh 自己的 `<路由>/<模型>`，平台**不翻译**——覆盖层挂上后 dsh 在 `session/new` 里就把它们当自己的模型报出来。

**两个已知边界**：

- `--patch` 是**整棵替换**插件的 `config`，不是深合并。用户自己在 profile 里声明过 `llm-pi-ai.providers` 时，平台跳过覆盖层并提醒一次（宁可少几个模型，也不能悄悄毁用户配置）。
- `reasoningEfforts` 不声明：端点是否接受 thinking 参数平台不知道，声明错会让整轮请求失败；不声明时 dsh 把它当普通模型。

## 诊断表

| 现象 | 真实原因 | 处理 |
|---|---|---|
| 整行不存在 | 该 family 两条通道都不满足（未装 + 无安装声明 + 无契约） | 装 CLI，或填路径卡 |
| `healthy: false` + `install.state: available` | 可装但没装 | 点「接入」（平台 npm 装），或 `POST …/install` |
| `install.state: blocked` | **前置条件不满足**（`blockedBy.missing` = `claude` 或 `npm`）：装下去也用不起来 | 先装 `claude` CLI / npm，状态会自己变回 `available`；界面不给按钮是设计，别绕过 |
| `healthy: false`，无 `install` | CLI 没装 / PATH 里没有 | 用户装 CLI 或填绝对路径（桌面版自启 PATH 缺 nvm 是常见根因） |
| `healthy: true` 但会话起不来 | 契约缺失/过期 | `POST …/activate`（契约会话） |
| 接入时 409 | 没装好就接入 / 没有安装声明 | 先解决"跑不起来"；或该运行时本就不由平台安装 |
| 刚装完仍 `false` | 列表缓存 ~30s 且是 **stale-while-revalidate**：过期后第一次仍返回旧值（后台才开始重建），第二次才是新值；前端只在打开时拉一次 | 刷新页面 → 等一个周期 → **第二次**查接口；**不要因此重装或改配置** |
| dsh 里看不到某个连接模型 | 该连接无 baseUrl/anthropicBaseUrl，或 `/models` 与手写 id 都空，或 profile 自建了 providers | 查连接配置与密钥；`/models` 401 = 密钥过期 |
| dsh 下拉里出现 `CONNECTION 2617…` 这类分组名 | UI 把 dsh 路由 id 当成"运行时自有模型" | 属于 UI 显示映射问题（`catalog.ts` 路由反查），不是运行时不可用 |

## 相关

- 运行时提供方全表与 `RUNTIME_PROVIDERS`：`runtime-configuration.md`
- 一步步怎么做（含计划模板、禁止项）：`skills/runtime-ops/SKILL.md`

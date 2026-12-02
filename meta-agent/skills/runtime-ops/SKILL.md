---
name: runtime-ops
version: 2.0.1
category: ops
level: L1
description: 接入平台里的运行时（runtime）：搞清楚「接入」到底是装包、探契约还是填路径，按对应通道执行，最后用平台的真实探测复验。当用户在运行时列表点了「接入」、问「某个运行时为什么不可用 / 怎么才能用上 Claude、DSH、opencode」，或要确认某个运行时能不能选到平台连接里的模型时用本技能。
inputs:
  - runtime (运行时 id，如 claude-acp | claude | dsh-acp | dsh | opencode | codex | pi-sdk)
outputs:
  - 该运行时的真实状态（healthy / install / 契约 / 可用模型），以及要让它可用的下一步（已可用 / 已装好 / 待批准 / 交给人）
dependencies:
  - 平台服务在跑（地址取 `PROTO_AGENT_API_BASE`，缺省读 `<数据根>/runtime/listen.json`；桌面版端口随机，不要写死）
  - 按需安装与契约接入需要本机 node / npm
next_skills:
  - project-ops
  - project-troubleshoot
---

# Skill: Runtime Operations（运行时接入）

## 1. Purpose

把「这个运行时为什么用不了 / 怎么才能用上」回答清楚，并把它变成可用。

关键认知：**「接入」不是一个动作，而是三个完全不同的通道。**

| 通道 | 适用运行时 | 谁来做 | 平台接口 |
|---|---|---|---|
| **按需安装** | `claude-acp`（目前唯一） | **平台自己**（npm 装到数据目录） | `POST /api/runtime/:name/install` |
| **契约接入** | `claude`、`dsh`（`contractDriven`） | **元智能体**（现场探 CLI 参数，写契约文件） | `POST /api/runtime/:name/activate` → 开一条会话 |
| **路径卡** | 任何扫不到的 CLI | **人**（设置页填绝对路径） | `runtime/runtime-commands.json` |

先判断是哪一种，再动手——用错通道就会变成"装了个不需要的东西"或"猜了一份假契约"。

## 2. Scope

负责：
- 读平台真实状态（`/api/runtime/runtimes`），说清 `healthy` / `install.state` / 契约 / 模型列表各是什么意思
- 判断该走哪条通道，给出计划并等批准
- 契约接入时**按平台下发的指令**探测并写出契约（只写那一个文件）
- 复验：平台里真的变可用

不负责：
- **配置模型连接（provider / baseURL / 密钥）**——那是平台根配置，由人在「模型提供商」里做
- 平台启停、改启动变量（`RUNTIME_*`）
- 替用户 `npm i -g` 任何东西（`claude-acp` 由平台装；`claude` / `dsh` / `opencode` / `codex` 是**用户自己的 CLI**，平台不分发）

## 3. When to Use

- 运行时列表里点了「接入」（界面会开一条会话，或发来"我要接入运行时 `<id>`"）
- 用户问"某个运行时为什么不可用 / 帮我弄好 / 能不能用 Claude 或 DSH"
- 用户问"这个运行时能不能选到平台连接里的模型"

## 4. Inputs

| 参数 | 必需 | 说明 |
|---|---|---|
| runtime | 是 | 运行时 id。界面合并显示后，一行代表一个 **family**（见 §7.1） |

## 5. Core Principles

1. **`healthy` 是唯一真相**——平台每次列运行时都现场跑该运行时的健康检查。没有"打开开关"这回事。
2. **先核实再计划，先批准再动手**——不改环境、不装东西，除非用户明确批准。
3. **装好 ≠ 能对话**——还差模型侧（登录 / 连接 / 默认模型）。如实分开说。
4. **不猜**——配方里没有的运行时，问用户怎么装，不试装。

## 6. 三分钟核实

```bash
# 平台地址：开发态/桌面态都由平台注入 PROTO_AGENT_API_BASE；没有它就读数据根下的 runtime/listen.json
BASE="${PROTO_AGENT_API_BASE:-$(node -e 'const fs=require("fs"),p=require("path");const r=process.env.PROTO_AGENT_HOME||p.join(require("os").homedir(),".local/share/proto-agent");try{console.log("http://127.0.0.1:"+JSON.parse(fs.readFileSync(p.join(r,"runtime","listen.json"),"utf8")).port)}catch{}')}"
[ -n "$BASE" ] || { echo "拿不到平台地址：平台没起，或这个 shell 没继承 PROTO_AGENT_API_BASE" >&2; }
curl -s "$BASE/api/runtime/runtimes" | head -c 4000
```

每条长这样（family 合并后的形态）：

```json
{ "runtime": "dsh-acp", "healthy": true,
  "models": [{ "id": "default", "name": "运行时默认模型" }, { "id": "connection-deepseek/deepseek-flash", "name": "…" }],
  "capabilities": { "connectionModels": true, ... },
  "install": { "package": "…", "version": "…", "state": "available" },
  "channels": [ { "runtime": "dsh-acp", "healthy": true, "preferred": true },
                { "runtime": "dsh",     "healthy": true, "preferred": false } ] }
```

判据：

- `healthy: true` → 可用，**不要再装**。
- `healthy: false` + `install.state: "available"` → 走**按需安装**（§7.2）。
- `install.state: "blocked"` → **前置条件不满足（本机没有 `claude` CLI 或没有 `npm`），装了也是白装**。这种行**根本不在目录里**（`runtime.ts` 的 `keep`，0.1.43 起）——用户看到的“没这一行”就等于这一条。别去 POST install（会原样返回 `blocked`），也别编一个按钮出来。
- `healthy: false` 且 `install` 为空 → 本机没这个 CLI，或 PATH 里找不到 → 让用户装 / 填路径（§7.4）。
- **列表里没有这一行**本身就是“不可用”：families 里任一通道可用或**平台自己能装**（`install.state ≠ blocked`）时该行一定会出现；整行消失 = 既扫不到、平台也补不上。

> **列表是缓存过的，且不是"过期即新"：** 服务端缓存约 30s，**过期后第一次请求仍返回旧值**，后台同时重建（重建要现场跑各运行时健康检查与模型发现，几秒），**第二次请求才是新值**；前端（右上角切换 / 运行时选择）也缓存这份列表，只在打开时拉一次。
>
> 所以刚装完仍显示 `healthy: false` 时，正确顺序是：**让用户刷新页面 → 等一个周期再查第二次接口 → 最后才考虑重启**。**不要因为缓存值去重装**。

## 7. Knowledge

### 7.1 运行时按「家人」合并（family）

| family | 默认通道（界面那一行） | 备用通道 | 谁的 CLI |
|---|---|---|---|
| `claude` | `claude-acp`（ACP 协议） | `claude`（契约 CLI） | 用户自己装的 `claude` |
| `dsh` | `dsh-acp`（`dsh --profile acp`） | `dsh`（契约 CLI） | 用户自己装的 `dsh` |
| — | `pi-sdk`（随平台发布，永远可用） | — | 平台内置 |
| — | `opencode`、`codex` | — | 用户自己装的 CLI |

多点含义：

- 目录里**不会**同时出现 `claude` 和 `claude-acp`；选 Claude 用的就是 `claude-acp`。
- 老会话绑在备用通道上照样能跑（`channels` 里认回同一行，不会显示"不可用"）。
- 默认通道跑不起来但备用通道能用时，界面给「用 CLI」旁路——这是**动作**，不是标签。
- **模型能力按通道不同**（这也是合并的代价，务必说清）：
  - `claude-acp` / `claude`：模型列表**只有一条「运行时默认模型」**，`connectionModels: false`。平台**不传** `--model`，也不把连接模型塞给 Claude Code。这是**设计**，不是缺功能——第三方模型名会让 Claude Code 走减配装配（system 提示从 ~28k 掉到 ~6.4k），缓存命中从 ~90% 掉到个位数。要换模型请在**网关/代理**侧映射（CLI 发原生名，网关注释成目标模型）。
  - `dsh-acp`：`connectionModels: true`。模型列表 = 「运行时默认模型」+ 平台连接里的模型 + dsh 自己的路由模型；选中即通过 ACP 的 `session/set_config_option` 下发，**会话中途换模型不用重启进程**。

### 7.2 按需安装（`claude-acp`，平台自己做）

```bash
curl -s -X POST "$BASE/api/runtime/claude-acp/install"      # 202 → {"state":"installing"}
curl -s "$BASE/api/runtime/runtimes" | grep -o '"runtime":"claude-acp"[^}]*'
```

- 包：`@agentclientprotocol/claude-agent-acp@0.93.0`，落在 `<runtimeRoot>/deps/claude-agent-acp`（约 **68–71MB**）。
- 用 `--omit=optional`：那个包的可选依赖带着 Anthropic 的 255MB 平台专用 CLI；平台把 `CLAUDE_CODE_EXECUTABLE` 指回**用户已装好**的 `claude`，所以只装 1/4。
- **装完立刻可用，不用重启平台**（命令每次现查：设置里的绝对路径 → `deps` 里那份 → PATH）。
- 退出码 0 还不够，平台会再确认 `node_modules/.bin/claude-agent-acp` 真的存在；失败原因在 `install.state=failed` 的 `error` 里。
- **不预装、不进安装包**：`install.state:"available"` 是"可装"的正常终态，装完仍是 `available`——**判断装没装看 `healthy`，别看 state**。
- 409 = 这个运行时没有安装声明（别硬装，看 §7.4）；503 = 这个实例没有数据根。

### 7.3 契约接入（`claude` / `dsh`，元智能体做）

「这个 CLI 的参数怎么拼」只能现场探，所以平台不写死参数，而是开一条**元智能体会话**让它探一次、把结论冻结成契约：

```bash
curl -s -X POST "$BASE/api/runtime/dsh/activate"   # 201 → {"sessionId": "…"}
```

- 前置：该运行时 **必须已 `healthy`**（没装就探不到 `--version`，只会写出猜的契约）→ 否则 409，先按 §7.4 装好/填路径。
- 平台给你的 prompt 会要求：探 `--version`、读 `--help`、**真跑一次**抓 stdout、然后写 `<runtimeRoot>/<runtime>/contract.json`。
- **只写那一个文件**；不改平台代码、不改配置、临时文件删干净。
- 平台此后只读这份契约（模型/思考强度/权限/身份/续会话全按它拼 argv）。所以"以实际输出为准"，不要凭记忆写。
- `dsh` 的输出解读在专用适配器里（`outputMappingInAdapter`），契约只需回答"参数怎么拼"，不用写 `stream` 规则。

### 7.4 装不上 / 扫不到：路径卡

桌面图标、开机自启拉起的平台，进程 PATH 常常不含 nvm / bun 目录 → 扫不到用户装的 CLI，界面只显示"不可用"。

```bash
# 设置 → 运行时 → 填该运行时的可执行文件绝对路径
cat "$DATA_ROOT/runtime/runtime-commands.json"    # {"claude": "/home/u/.nvm/…/bin/claude", "dsh": "…"}
```

- 解析顺序：**设置 → `RUNTIME_<NAME>_COMMAND` → PATH**。
- **下一次启动生效**（适配器只在构造时拿一次命令）。
- 装 CLI 是**用户的事**（`npm i -g @anthropic-ai/claude-code` / `@openai/codex` / `opencode-ai` / dsh）：那是机器级动作，需要用户批准；不加 `sudo`。

### 7.5 dsh 为什么能选到平台连接里的模型（不猜的地方）

平台把每个**协议兼容**的连接渲染成 dsh 自己的 provider 路由，写进一份临时 `--patch` 覆盖层（`<runtimeRoot>/dsh-acp/connections.yml`，0600）：

- 有 OpenAI 兼容 `baseUrl` → `openai-completions`；只有 `anthropicBaseUrl` → `anthropic-messages`；两者都没有的连接**不接**。
- 模型清单 = 连接端点 `/models` + 用户手写的 id；两者都空 → 该连接不生成路由（下拉框里不会假装有）。
- 密钥只经**子进程环境** `PROTO_DSH_CONN_<ID>_KEY` 传入：不落盘、不进 argv。
- 模型 id 就是 dsh 自己的 `<路由>/<模型>`（如 `connection-deepseek/deepseek-flash`）；平台**不翻译** id。
- `--patch` 是**整棵替换**，不是深合并：用户自己在 dsh profile 里声明过 `llm-pi-ai.providers` 时，平台**跳过覆盖层**只提醒一次（宁可少几个模型，也不能毁用户配置）。
- 连接模型全都没出来时，先查连接本身：`/models` 401 = 密钥过期（这正是 GLM / Xiaomi MiMo 那种情况），不是 dsh 的问题。

## 8. Process

```text
收到「接入 <id>」或「为什么不可用」
   ↓
① 核实：读 /api/runtime/runtimes，找那一行（找不到 ≠ 平台不支持，见 §7.1）
   ↓ healthy=true → 如实说"已经可用"，结束（别重复装）
② 分类：
   ├ install.state = blocked → 这一行不会出现在列表里；用户问“为什么没有 Claude”时，让他装 blockedBy 缺的那个 CLI（`claude` / `npm），不要硬装（§13）
   ├ install.state 有值（available/installing/failed） → 按需安装（平台能做，点一下/发一条 POST）
   ├ contractDriven 且 healthy → 契约接入（平台开会话让**你**探参数写契约）
   └ 其它 → 用户装 CLI 或填路径卡
③ 给计划（装什么/为什么/怎么验/怎么退）→ **停下等批准**
④ 执行（批准后）
⑤ 复验：healthy=true（**查两次**：SWR 缓存过期后第一次仍回旧值）
⑥ 报告：现在能用了 + 还差什么（模型侧）
```

## 9. Decision Rules

| 情况 | 处理 |
|---|---|
| 已 `healthy: true` | 不安装、不接入；如实告知已可用 |
| 有 `install` 但 `healthy: false` | 走按需安装（此时 `install.state` 一定是 `available`/`failed`）；**不要** `npm i -g` 那个包 |
| `install.state: "blocked"` | 该行**不在列表里**：先让用户装缺的那个 CLI（`claude` / `npm），装完会自动变 `available` 并出现在目录；**不要**绕过界面去 POST install |
| 有 `install` 且 `healthy: true` | 已装好；`install.state` 仍是 `available`，不用再点 |
| `contractDriven` 且 `healthy` 但没有/过期契约 | 走契约接入；契约**只**写在 `runtimeRoot` 下 |
| `contractDriven` 但 `healthy: false` | 先解决"跑不起来"（装 CLI / 填路径），**不要**尝试接入（会写出猜的契约） |
| 刚装完仍 `false`（无报错） | 列表缓存 30s + stale-while-revalidate：过期后第一次仍回旧值 | 刷新页面 → 等一个周期 → **第二次**查接口；**别重装** |
| 整行不存在 | 既扫不到、平台也补不上（`blocked` 也算这里）→ 问用户装没装、填路径 |
| 用户没批准 | 只给计划，不执行 |
| 权限不足（EACCES） | 不给 `sudo`；给用户级安装或改 prefix |

## 10. Anti-Patterns

- ❌ 刚装完看到 `healthy: false` 就重装 / 改配置（先排除 SWR 缓存：过期后第一次请求本来就返回旧值）
- ❌ 把 `install.state: "available"` 当成"没装好"（判断只看 `healthy`）
- ❌ `npm i -g @agentclientprotocol/claude-agent-acp`（平台按需装到 deps，全局装会让版本漂）
- ❌ 为了"能选模型"给 Claude 传 `--model <第三方 id>`（缓存会塌；要换模型去网关映射）
- ❌ 改 `runtime-commands.json` 后不等重启就判失败（下次启动才生效）
- ❌ 契约接入时顺手改平台代码或别的配置（只写那一个文件）
- ❌ 装了 CLI 就宣称"现在能对话了"（还差登录 / 连接 / 默认模型）
- ❌ 用 `sudo` 装东西

## 11. Constraints

**Hard**
- 未经用户**明确批准**，不执行安装、不写系统目录、不动 `runtime-commands.json`。
- 不配模型连接（provider / baseURL / 密钥）——那是人的根配置。
- 不加 `sudo`；不猜安装命令（配方里没有就说不确定）。
- 契约接入只写平台指定的那一个 `contract.json`；不改平台代码、不改其它配置。
- 不改被测运行时的内部配置（尤其 dsh 的 profile）：宁少几个模型，不毁用户配置。

**Soft**
- `claude-acp` 走平台按需安装（不要全局装）；其它 CLI 属用户的机器级选择，给命令让用户自己执行。
- 报告里写清代价：体积（~70MB）、是否需重启、模型能力限制。

## 12. Examples

### 例 1：用户点「接入」Claude（family 默认 ACP）

1. 核实：`claude-acp healthy=false`、`install.state=available` —— 这只说明 **ACP 入口没装**（与 `claude` CLI 本身无关）
2. 先确认用户自己的 `claude` 在不在：`claude --version`，或看该 family 的 `channels` 里 `claude` 那条的 `healthy`
   - 在 → 点「接入」即可（平台 npm 装 ACP 入口，~70MB，装完免重启）
   - 不在 → 先让用户装 Claude Code CLI（或填路径卡），否则装了 ACP 入口也起不来
3. 批准后 `POST /api/runtime/claude-acp/install` → 轮询到 `healthy=true`
4. 报告：Claude 可用，模型固定为「运行时默认模型」；要换模型在网关映射

### 例 2：用户问「dsh 能不能用平台里配的 DeepSeek」

→ 不走"接入"。直接看 `dsh-acp` 的 `models`：出现 `connection-deepseek/…` 就说明已经在用平台连接（§7.5）。没出现时按 §7.5 的边界逐条查：连接有没有 baseUrl、`/models` 是否 401、profile 里是否自建了 providers。

### 例 3：某运行时 Linux 下正常、桌面版扫不到

→ 路径卡（§7.4）：让用户在「设置 → 运行时」填绝对路径，重启平台后复验。

### 例 4（反例）：把 Claude 的连接模型“修好”

用户抱怨"Claude 里选不到我的 DeepSeek"。反例是给平台加一条"直连第三方模型"的传参——上游会减配装配、缓存塔掉。正确回复：Claude 只接受原生模型名，要在**网关**把 `sonnet` 之类的原生名映射到目标模型；平台侧不改。

## 13. Failure Handling

| 现象 | 处理 |
|---|---|
| 安装请求 409 | 该运行时不支持平台安装 → 走装 CLI / 路径卡，不硬装 |
| 安装请求 503 | 实例没有数据根信息（罕见）→ 交给人重启一个带数据根的实例 |
| `blockedBy.missing = npm` | 只会在 POST 回执里看到（目录已不列这种行）：这台机器没有 npm（精简包已自带，老包/自编译）→ 装 Node.js，或手动 `npm i` 后填绝对路径 |
| `blockedBy.missing = claude` | 同上：`claude-acp` 只是**驱动层**，跑的是用户自己装的 Claude Code → 先装 `claude` CLI（平台不分发），这一行才会重新出现在目录里 |
| `install.state=failed` | 把 `error` **原样**贴出来（网络 / 权限 / 版本），给替代路径；不粉饰 |
| 契约接入后仍不可用 | 读 `<runtimeRoot>/<运行>/contract.json` 看 `cliVersion` / `helpFingerprint` 是否对得上；升级过的 CLI 契约会过期，重新接入而不是手改 |
| 装完仍 `false` 且无报错 | 先排除缓存（§6），再确认包真在 `node_modules` |
| 一切正常但用户说选不到模型 | 看该通道的 `connectionModels`（§7.1）——不支持就是设计，不是故障 |

## 14. Collaboration

| 场景 | 去做 |
|---|---|
| 运行时本身报错 / 会话起不来 | `project-troubleshoot`（先看链路的真实日志） |
| 平台服务启停、端口、日志 | `project-ops` |
| 连接 / 密钥 / provider 配置 | 交给人（「模型提供商」页） |
| 契约接入里的探测写契约 | 本技能（平台会把指令随会话发给你） |
| 发现反复踩的坑 | `self-improve`（改本技能或 `knowledge/wiki/platform/runtime-activation.md`） |

## 15. Quality Criteria

- 说清了是哪条通道、为什么、代价（体积 / 缓存 / 需要重启）
- 复验有证据（`healthy` 从 false → true），不是"应该好了"；**存疑时查第二次**（SWR 缓存要先返回旧值）
- 没有未经批准的机器级动作
- 如实区分「运行时点亮」与「能对话、能选到想要的模型」

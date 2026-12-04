<div align="center">
  <img src="docs/assets/logo.svg" alt="PutongAgent" width="120" height="120">

  # PutongAgent

  **一个自己部署的多 Agent 平台：组建你自己的 Agent 团队，让它们互相通信、分工协作、把活干完。**

  [![CI](https://github.com/wenyaozhixing/putongagent/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/wenyaozhixing/putongagent/actions/workflows/ci.yml)
  [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
  [![Node](https://img.shields.io/badge/node-%E2%89%A522.19-brightgreen.svg)](https://nodejs.org)
  [![Platform](https://img.shields.io/badge/platform-linux%20%7C%20macOS%20%7C%20Windows-lightgrey.svg)](#运行与端口)
  [![Download](https://img.shields.io/github/v/release/wenyaozhixing/putongagent?label=download&color=blue)](https://github.com/wenyaozhixing/putongagent/releases/latest)
  [![Website](https://img.shields.io/badge/website-putongagent.com-orange.svg)](https://www.putongagent.com/)

  [English](README.md) · [简体中文](README.zh-CN.md)

</div>

---

## 这是什么

PutongAgent 是一个跑在你自己机器上的**多 Agent 平台**。你得到的不是一个助手，而是一支**团队**：
一个负责拆解目标的规划者、一个写代码的执行者、一个专门挑毛病的审查者、一个负责上线的运维者。
需要多少就建多少，每个都干它最擅长的那一段。

每个 Agent 都是**独立的干活单位**——有自己的角色与规则、自己的技能、自己的长期记忆、自己的 Git 历史；
不是同一个机器人换几套提示词。

**Agent 之间能互相通信。** 任意一个 Agent 都可以把任务派给另一个 Agent，等它回话，还能继续来回多轮；
一个协调者可以同时把活分给多个 Agent 并行推进，再把结果收回来。Agent 还能编成小组、按自己的时间表定时干活、
接那些比一次对话更长命的任务。

**Agent 会自己进化。** 缺某个能力时，它改自己的文件来补——不用重训模型、不用迁数据库。
每次改动都落在 Git 里，你可以看 diff、审一遍、或者直接回滚。

而且一切**都是你的**：只监听本机，全部存成一个能读、能拷、能删的目录，不往外面报任何数据。

```text
                    ┌───────────────┐
                    │    协调者     │  拆解目标
                    └───────┬───────┘
              ┌─────────────┼─────────────┐
              ▼             ▼             ▼
        ┌──────────┐  ┌──────────┐  ┌──────────┐
        │  编码    │  │   审查   │  │   运维   │
        └──────────┘  └──────────┘  └──────────┘
        每个：agent.md · skills/ · knowledge/ · memory/ · git
```

**一个 Agent 具体是什么**：一个文件夹。`agent.md` 定义它是什么角色、遵守什么规则，`skills/` 是它会什么，
`knowledge/` 是它知道什么，`workflows/` 是它怎么做，`memory/` 是它记住了什么。背后没有数据库、没有独立服务——
所以 Agent 可以被拷贝、被 diff、被 fork、被回滚。

**适合谁**：想在自己机器上养一支 Agent 团队、要可审计、可版本控制、中间不插第三方的人。
**不适合谁**：想要开箱即用 SaaS、想交给别人托管的人。这是自己部署的 Web 应用。

[官网](https://www.putongagent.com/) · [下载](https://github.com/wenyaozhixing/putongagent/releases/latest) · [文档](https://www.putongagent.com/docs/) · [智能体市场](https://www.putongagent.com/market/) · [参与贡献](CONTRIBUTING.md) · [安全](SECURITY.md)

## 快速开始

需要 **Node.js ≥ 22.19**；Windows 上还需要 [Git for Windows](https://git-scm.com/download/win)（平台要用到 `bash`）。

不想装环境？ 直接从 **[Releases 页](https://github.com/wenyaozhixing/putongagent/releases/latest)** 下载
Windows / macOS / Linux 的现成安装包（文件托管在 GitHub，可用 `SHA256SUMS.txt` 校验）。
下面是从源码跑的步骤。

```bash
git clone https://github.com/wenyaozhixing/putongagent.git && cd putongagent

# 1. 装依赖：根目录与 common/ui 是两个独立的包，两边都要装
npm install --include=dev
npm --prefix common/ui install --include=dev

# 2. 构建前后端
npm run build

# 3. 启动，然后用浏览器打开 http://127.0.0.1:8091
npm run serve
```

首次启动会要求同意许可条款；同意后进入主界面。接下来三件事：

1. **配置模型**：在设置里加一条模型连接（填 API 地址、密钥、模型名），平台只跑本地，不代你发请求到别处。
2. **创建 Agent**：在“创建智能体”里描述你要的 Agent，元 Agent 会生成工作区目录（`agent.md` / `skills/` / `knowledge/` / `workflows/`）。
3. **开口说话**：进入该 Agent 的会话，直接给它任务；长任务它会自己登记后台任务，完成后回来汇报。

源码运行时**数据根就是克隆下来的这个目录**——`agents/`、`runtime/`、`shared-pool/` 都写在里面，删掉目录即清理干净。想放到别处就设 `PROTO_AGENT_HOME=/某个路径`；换端口用 `API_PORT=9000 npm run serve`。

> 想后台常驻而不占着终端：`npm start` / `npm stop` / `npm status`（等价于 `node common/scripts/server.mjs`）。
> Linux / macOS 上可以改用 `bash common/scripts/install.sh` 装依赖：它除了两者都装，还会写依赖指纹（`node_modules/.deps-fingerprint`），**`npm start` 需要这个指纹才肯启动**；手动用上面两条 `npm install` 装则没有该文件，请用 `npm run serve` 启动。

## 界面

![智能体市场：每个 Agent 是一个可安装、可独立进化的工作区](docs/assets/screenshot-market.png)

上面是市场页（`/market`）：每个卡片都是一个完整的 Agent 工作区。装下来就落在 `agents/<名字>/`，
是可以直接改、直接 fork、直接用 Git 回滚的普通目录。

## Agent 之间怎么协作

组队协作不是画在图上的概念，下面四件事在平台里都是真功能：

| 你想做什么 | 平台怎么做 |
|---|---|
| 把活交给别的 Agent 并拿回结果 | 点对点派活——任务在目标 Agent 自己的会话里跑，还能在同一个会话里继续追问，来回多轮 |
| 一个目标要几个人同时干 | 协作批次：一个协调者把活分出去，每一步生成自己的子会话与交付物，进度按步跟踪（`plan.md` 所有参与者都能读） |
| 团队要能管起来 | Agent 分组：把 Agent 编进命名的组，按团队来用，而不是一长条列表 |
| 团队不靠你盯着也能干活 | 定时任务与后台任务：到点自己起来干活，干完回来汇报 |

每一步产出的都是带校验和与结论的真实交付物，所以协调者可以只打回某一步、只重跑那一步，不影响其他人在做的部分。

## 特性

- **组一支 Agent 团队**：要多少建多少，每个都是独立的干活单位，有自己的角色、资产和 Git 仓库
- **Agent 之间真能协作**：点对点派活并取回回复、多 Agent 来回对话、一次分给多个并行跑、按组管理、定时自主开工
- **把干法写进资产**：可复用的工作流，每个 Unit 都有明确的 Gate，Gate 不过就不算完成——结论靠证据，不靠自报
- **自进化**：缺能力就改自己的 `skills/`、`knowledge/`、`workflows/`，每次改动都是一个可审可回滚的提交
- **File-first**：文件系统是唯一事实来源，Git 就是版本、历史与回滚
- **Agent 即目录**：新建一个 Agent = 新建一个目录，随包带走、随手 fork
- **多 Runtime**：pi-sdk / opencode / codex / claude / dsh 均可接入，换模型不改资产
- **本地优先**：默认只监听本机，数据不出机器，没有遥测
- **三端一致**：Linux / macOS / Windows 同一套代码，OS 差异只出现在 `platforms/`

## 和别的项目比

大多数 Agent 工具是**给你写代码用的库**；PutongAgent 是**拿来跑的应用**：界面、调度、团队管理、
基于 Git 的资产存储都已经在里面，你要写的只有 Agent 本身。

| | PutongAgent | LangChain / LangGraph | CrewAI | OpenClaw |
|---|---|---|---|---|
| 你拿到什么 | 自己部署的应用（界面 + 接口 + 引擎） | Python/JS 库 | Python 框架 | 聊天应用里的个人助手 |
| Agent 存在哪 | 一个目录里的文件，用 Git 管版本 | 你仓库里的代码 | 代码 + YAML 角色 | 配置 + 插件 |
| 一个 Agent 是什么 | `agent.md` + `skills/` + `knowledge/` + `workflows/` + `memory/` | 你编程出来的图/链 | 一个带目标与工具的角色 | 一个带插件的会话 |
| 质量怎么卡 | 工作流的 **Gate**：不通过就不算完成 | 你自己写 | 你自己写 | 你配的护栏 |
| 多 Agent | 内建：派活、协作批次、分组、定时 | 靠图编排 | 内建（crew） | 会话与子 Agent |
| 自我改进 | Agent 改自己的资产，每次改动都是一个提交 | 重新构建部署 | 改代码 | 装技能/插件 |
| 跑在哪 | 你自己机器、只监听本机、无遥测 | 你部署到哪就是哪 | 你部署到哪就是哪 | 你的设备 |

想把 Agent 嵌进现有服务，LangGraph 或 CrewAI 更合适；想要**一支你能运营、能审计、
像源码一样管版本的 Agent 团队**，就用这个。

---

## 文档

长篇设计记录都在 [`docs/`](docs/)：

| 想了解 | 看这篇 |
|---|---|
| 架构基线 | [`docs/技术架构设计.md`](docs/技术架构设计.md)、[`docs/整体设计.md`](docs/整体设计.md)、[`docs/模块设计.md`](docs/模块设计.md) |
| Agent 背后的提示词与能力地图模型 | [`docs/Agent提示词与能力地图设计.md`](docs/Agent提示词与能力地图设计.md) |
| 接一个新 runtime | [`docs/runtime-provider-guide.md`](docs/runtime-provider-guide.md) |
| 详细设计（40+ 篇） | [`docs/详细设计/`](docs/详细设计/)——工作流引擎、会话层、存储、安全、自进化、调度器等 |
| 路线图 | [`docs/产品Roadmap.md`](docs/产品Roadmap.md) |

这些都不是跑起来的必读项，它们只是“为什么这么设计”的说明。

## 参与

欢迎提交贡献。要点：两个包都要装，`npm run typecheck`、`npm test`、`npm run build` 三项必须过，
修 bug 要带一条能复现的测试。完整说明和不可破的架构约束见 **[CONTRIBUTING.md](CONTRIBUTING.md)**。

安全问题**不要**开公开 issue，见 **[SECURITY.md](SECURITY.md)**。

## 现状

早期但可用：平台能跑，测试全绿，核心能力（Agent、工作流、技能、记忆、多 Agent 派活、定时）已实现。
边界还在动——界面、市场接入、运行时适配器是变化最快的三块。1.0 之前会有破坏性变更。

---

## 核心设计

每个 Agent 是一个完整的工作空间，核心只有四样：

```text
Agent
├── agent.md     # 系统提示词：我是谁、遵守什么规则、有什么能力
├── skills/      # 会什么（每个 Skill 一个 SKILL.md）
├── knowledge/   # 知道什么（wiki 条目）
├── workflows/   # 怎么做（每个 Workflow 一个 workflow.yaml）
└── memory/      # 长期记住什么
```

```text
Knowledge  → 知道什么
Skill      → 会什么
Workflow   → 怎么做
agent.md   → 系统提示词（自我定义）
Memory     → 长期状态
```

平台机制只依赖这四样资产 + 多 Agent 管理 + Git。没有进化状态机、没有 Benchmark 服务、没有经验沉淀模块。

## Workflow 执行骨架

Workflow 是 Agent 的可复用执行能力：

```text
Unit
 ↓
Action（skill → Runtime 执行）
 ↓
Gate
 ├─ PASS → 下一 Unit
 └─ FAIL → 重试 / 回溯 / 中止
```

Workflow Engine 只负责可靠执行已选择的 Workflow；理解意图、选择 Skill 是 Agent 自己的事。

## 进化

Agent 是**可自进化的**：能力不足时，Agent 通过修改自己的四样核心资产（agent.md / skills / knowledge / workflows）来进化。修改通过 Skill 执行完成（如 `self-improve`），由 Git 记录版本、支持回滚。平台上没有独立的进化模块——进化就是"Agent 改自己的资产"。

---

## 仓库结构

```text
PutongAgent/
│
├── common/                    # 通用代码（不含任何 OS 判断）
│   ├── engine/
│   │   ├── agent/             # 多 Agent 管理（Workspace / Repository / SkillRunner）
│   │   ├── workflow/          # Workflow Engine（加载 / 调度 / Gate）
│   │   ├── knowledge/         # Knowledge Store
│   │   ├── runtime/           # Runtime Adapter（pi / opencode / codex / claude / dsh）
│   │   ├── session/           # 对话 Session（创建 / 发送 / 中止 / 持久化）
│   │   └── storage/           # Git 封装
│   ├── server/                # HTTP API + 静态服务（UI 与 API 同源单端口）
│   ├── ui/                    # Web UI（Agent 管理 + 对话 + 资产浏览）
│   ├── desktop/               # 桌面版壳（Windows NSIS / macOS Swift），本仓不含发布流水线
│   ├── dsh-extension/         # DSH 实时流式扩展
│   ├── scripts/               # 安装 / 启停 / 打包
│   └── tests/
│
├── platforms/                 # 唯一跟操作系统说话的地方
│   ├── index.ts               # 按 process.platform 选实现（核心不许出现平台判断）
│   ├── _posix.ts
│   └── <os>/                  # linux / macos / windows
│       ├── os.ts              # 进程、路径、编码、文件名、shell、数据目录
│       └── shell.ts           # Electron 壳的按平台入口
│
├── meta-agent/                # 元 Agent：agent.md + skills/ + knowledge/ + workflows/
├── agents/                    # 用户创建的 Agent（各自独立 git 仓库，被 .gitignore 排除）
│
├── docs/                      # 设计与研究文档
├── common/brand/              # 品牌图标唯一源（安装包 / 托盘 / 官网都由它生成）
├── runtime/                   # 运行时数据（session / model-connections，不进 git）
├── package.json
└── tsconfig.json
```

## Meta-Agent

`meta-agent/`（仓库根目录，属于平台）是元 Agent，负责创建、修复 Agent。它本身也是普通 Agent Workspace；新 Agent 从 Meta-Agent Fork，继承其核心资产，之后独立进化，不与源同步。

## 实现原则

### File-first

```text
Filesystem = Source of Truth
Git        = Version / History / Rollback
```

### 二元分工

```text
Agent → 执行
Gate  → 验收
```

### 最小化

平台只提供：多 Agent 管理、Runtime 执行、Workflow 调度、Knowledge 存取、会话、Git。不引入数据库、独立 Benchmark 服务、独立 Asset Registry。

---

## 开发

界面是独立包（根目录没有 workspaces），**两边都要装**：

```bash
bash common/scripts/install.sh    # 一次装根 + common/ui，并写依赖指纹
npm run typecheck && npm test     # 类型检查 + 全量用例
npm run build                     # tsc + 界面构建，产物在 dist/ 与 common/ui/dist/
```

## 运行与端口

```bash
npm start                 # 后台启动 API + UI（= node common/scripts/server.mjs start，跨平台）
npm status                # 查看状态与健康
npm restart               # 重启
npm stop                  # 停止

npm run serve             # 构建前后端，单端口同源：UI 与 API 同在 8091
npm run api               # 先 build，再前台只跑 API（8091）

common/scripts/server.sh start   # POSIX 薄壳：api 交给 server.mjs，只额外起 vite dev server（8092）；Windows 用上面的 npm 命令
```

后台启动后 API 的 PID / 日志在 `$XDG_RUNTIME_DIR/proto-agent/api.pid` 与 `~/.local/state/proto-agent/logs/api.log`（`common/scripts/server.sh` 另起的 vite dev server 才用仓库内 `.run/` 的 `ui.pid` / `ui.log`）。按 PID 停止，不会触碰脚本之外的进程。

| 服务 | 端口 | 环境变量覆盖 |
|------|------|--------------|
| Agent API（后端） | `8091` | `API_PORT` |
| Web UI（前端，Vite dev 代理 `/api` → `8091`） | `8092` | `UI_PORT` |

- 单端口形态（`npm run serve`、打包版）：UI 与 API **同在** `http://localhost:8091`，不存在 `8092`
- 开发形态：Vite dev server 在 `http://localhost:8092`，把 `/api` 代理到 `8091`
- 单起 API：`npm run api`（仅 `8091`）
- `/api/runtime` 可用于健康检查：`curl http://localhost:8091/api/runtime`

## 许可证

[MIT](https://opensource.org/license/mit)（全文见 `LICENSE`）：**任何人都可以自由使用、修改、分发、销售本软件，包括商业用途与闭源产品。**

唯一的条件是：在软件副本或实质性部分中保留版权声明与许可声明。没有源码开放义务，也没有著佐权约束——您可以把修改后的版本作为闭源产品或对外服务运营。

商业支持、企业定制由西安文鳐知行科技有限公司提供（寄信 `wenyaozhixing@qq.com`）——它不改变 MIT 许可证授予您的权利。

产品官网：<https://www.putongagent.com/> · 企业方案：<https://www.putongagent.com/pricing/>

## 这个构建与原版的差别

本仓是**社区版**：市场功能完整，但**不含支付层**。与商业版相比少了这些（设计记录见
`docs/详细设计/33-钱包与交易闭环设计.md`、`28-Agent市场接入设计.md`，实现代码不在本仓）：

- 微信支付 / 支付宝下单、订单查询与回调
- 钱包、退款、提现与作者收益结算（客户端 `common/engine/market/pay.ts`、服务端 `common/server/routes/market-pay.ts`）
- 购买入口与二维码弹窗

市场其余能力完整保留：浏览、搜索、安装、更新、上架投稿、审核。付费商品仍会出现在列表里（如实标注价格），
但安装时服务端返回 `402 payment_required`——「有付费商品但这个构建不收钱」是如实表达，不假装它们免费。

<div align="center">

# PutongAgent

### File-first Agent engineering architecture

**目录 + 文件 + Git，构建可执行、可进化、多 Agent 协作的平台。**

</div>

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
│   ├── desktop/               # Electron 壳（Windows / macOS）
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
├── docs/
├── runtime/                   # Runtime 运行时数据（session / model-connections，不进 git）
├── CLAUDE.md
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
bash common/scripts/install.sh    # 一次装根 + common/ui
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

```
Required Notice: Copyright (c) 2026 西安文鳐知行科技有限公司 (PutongAgent contributors).
Commercial use requires a separate commercial license — contact wenyaozhixing@qq.com.
```

[PolyForm Noncommercial 1.0.0](LICENSE)：**个人与非商业用途可自由使用、修改、分发**（包括自建、自改、分享给朋友）；
**商业用途需要单独授权**（寄信 `wenyaozhixing@qq.com`）。商业版由西安文鳐知行科技有限公司提供。

## 这个构建与原版的差别

本仓是**社区版**：不含支付层。与商业版相比少了这些（都在 `docs/详细设计/33-钱包与交易闭环设计.md`、
`28-Agent市场接入设计.md` 有设计记录，代码不在本仓）：

- 微信支付 / 支付宝下单、订单查询与回调（`hub/hub/pay_*.py`、`api_order.py`）
- 钱包、退款、提现与作者收益结算（服务端 `hub/hub/wallet/`、客户端 `common/engine/market/pay.ts` 与 `common/server/routes/market-pay.ts`）
- 购买入口与二维码弹窗（`common/ui/src/views/market-pay.tsx`）

市场其余能力完整保留：浏览、搜索、安装、更新、上架投稿、审核。付费商品仍会出现在列表里（如实标注价格），
但安装时服务端返回 `402 payment_required`——「有付费商品但这个构建不收钱」是如实表达，不假装它们免费。

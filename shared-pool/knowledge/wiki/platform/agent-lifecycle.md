# Agent Lifecycle Management

> 置信度：高 | 来源：engine/agent/ + CLAUDE.md | 最后更新：2026-09

## Agent 是什么

Agent = 一个 Workspace 目录：

```text
agent/
├── agent.md           # 系统提示词（我是谁、遵守什么规则）
├── skills/            # 会什么
├── knowledge/         # 知道什么
├── workflows/         # 怎么做
└── .agent/
    ├── manifest.yaml  # name 等元信息
    └── runtime.yaml   # provider / model / permissions
```

## 创建流程

```text
Meta-Agent → Fork（快照复制核心资产）→ New Agent Workspace
```

- 新建 Agent **永远从 meta-agent fork**，不是空目录
- fork 用 `git archive` 从**已提交的 revision** 导出
- 源仓库必须干净
- 复制时排除 `.git` 和 `sessions/`
- fork 时会重写 agent.md 第一段里的自称（H1 与身份块）

## 继承规则

- 继承只在**创建时**发生（fork 快照复制）
- 之后下游 Agent 终生独立，不与源同步
- 平台没有运行时同步公共资产的机制

## 必需资产

- `agent.md`：必须存在
- `.agent/manifest.yaml`：必须有非空 `name`
- 默认还要求 `.git/HEAD`

## 进化约束

Agent 只能修改自己的这四类资产（外加自己的 `gene.local.md` 本地层）：

```text
agent.md / gene.local.md / skills/ / knowledge/ / workflows/
```

平台核心基因 `gene.md` **不在这里**：全平台唯一一份，在共享池根（`<数据根>/shared-pool/gene.md`），
由人批准后改、下一轮全平台一起生效（2026-11-03 从「每个 Agent 一份」改过来）。工作区里若还有同名文件，
那只是迁移前的遗留副本，池里有平台基因后它就不再被读到，也不许再 `git_commit`。

禁止修改：
```text
.agent/ / 权限 / 密钥 / Runtime 配置 / 平台代码 / 其他 Agent
```

## 关键不变量

| 不变量 | 说明 |
|--------|------|
| meta-agent 不能创建也不能删除 | 平台硬编码 |
| 新建 Agent 永远从 meta-agent fork | 不是空目录 |
| fork 源必须干净 | git status 无未提交改动 |
| 进化不能删除自身自进化入口 | `agent.md` 的 Self-Evolution 段 + `skills/self-improve/` |

## Session 与资产指纹

- `agent.md` / `skills/` 是创建时烤进系统提示词的
- 每轮开始时比对 `Session.assetsFingerprint`
- 变了就 dispose + runtime session 重建
- 这是自进化「本会话下一轮生效」的实现
- `knowledge/` / `workflows/` 是模型当场读的，故意不纳入指纹

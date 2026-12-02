# Agent 提示词与能力地图设计

## 1. 目的

`agent.md` 是 Agent 的长期行为定义，也是 Agent 的**能力地图**。它应该足够短、稳定、通用，但让 Agent 知道自己有什么能力以及去哪里找到这些能力。

核心原则：

> **agent.md 是宪法 + 能力地图，不是操作手册，也不是百科全书。**

## 2. 四类核心资产

```text
agent.md   → 我是谁、目标、长期原则、能力地图
skills/    → 我会什么：具体能力与方法
knowledge/ → 我知道什么：事实、背景、领域资料
workflows/ → 我怎么稳定做：结构化执行程序
```

职责边界：

| 资产 | 解决的问题 | 内容粒度 |
|---|---|---|
| `agent.md` | 我是谁、怎么决策、有什么能力 | 短小、长期、导航级 |
| `skills/` | 具体怎么做 | 一个 Skill 一个完整说明 |
| `knowledge/` | 需要知道什么 | 按主题组织的知识 |
| `workflows/` | 复杂任务如何稳定执行 | 一个 Workflow 一个定义 |

## 3. Capability Map

能力地图必须回答：

> **我有什么？这些能力分别用于什么？去哪里找到详细内容？**

因此推荐在 `agent.md` 中维护三类信息：

### Skills

列出 Agent 当前可以主动选择的重要 Skill，并提供一句话用途。

### Knowledge

给出 Agent 当前主要知识领域的概要，而不是罗列所有文件路径。

### Workflows

列出 Agent 当前可以主动选择的重要 Workflow，并提供一句话用途。

能力地图的粒度应保持在“导航”级：

```text
✅ coding — 编写和修改代码
✅ verify — 验证任务结果
✅ self-improve — 改进 Agent 长期能力

❌ knowledge/wiki/foo.md — 某篇具体文档
❌ skill 中的完整执行步骤
❌ workflow 的所有 Unit / Action / Gate
```

### 为什么要列能力

只写：

```text
Skills 在 skills/
Knowledge 在 knowledge/
Workflows 在 workflows/
```

信息不足，Agent 仍不知道自己实际能做什么。

### 为什么又不能列得过细

如果把几十个 Skill、上百个 Knowledge 条目和所有 Workflow 细节全部写入 `agent.md`：

- 系统提示词会持续膨胀。
- 新增能力需要频繁同步。
- 很容易出现过期信息。
- 当前任务的大量无关能力会进入上下文。

因此推荐：

```text
agent.md
  ↓
能力地图：名称 + 简述 + 位置
  ↓
根据任务选择候选能力
  ↓
读取具体 Skill / Knowledge / Workflow
  ↓
执行
```

## 4. 动态发现

能力地图不是强制调用列表。

Agent 应先理解用户目标，再根据地图发现候选能力，然后读取实际资产确认用途、输入、限制和方法。

```text
用户目标
  ↓
理解目标
  ↓
Capability Map
  ↓
读取候选资产
  ↓
选择 Skill / Knowledge / Workflow / Tool
  ↓
执行
  ↓
验证
```

能力新增、删除或修改后，应更新能力地图中的对应条目；但完整操作细节始终留在能力自身。

## 5. Knowledge 概要的原则

Knowledge 概要描述“Agent 掌握哪些知识领域”，而不是描述 Knowledge Store 的目录结构。

推荐：

```text
Agent architecture — Agent / Skill / Workflow / Runtime 设计
Self-Evolution — 自进化、学习与改进方法
Platform research — 平台实现与技术研究
```

不推荐：

```text
knowledge/wiki/
knowledge/raw/
knowledge/research.md
knowledge/learning.md
...
```

目录结构可以放在 `knowledge/README.md`；只有对 Agent 决策有帮助的入口才值得出现在 `agent.md`。

## 6. Workflow 的原则

Workflow 解决“复杂事情如何稳定完成”，但 Agent 负责决定“是否需要 Workflow、选择哪个 Workflow”。

Workflow Engine 只负责可靠执行已经选择的 Workflow，不代替 Agent 理解目标或决定能力。

对于已经废弃或替代的 Workflow，应明确标记为 legacy，避免与当前正常入口竞争。

例如 Self-Evolution V1：

```text
正常入口 → self-improve Skill
legacy   → evolve-* Workflow
```

## 7. Self-Evolution 与能力地图

Self-Evolution 本质是修改 Agent 的四类核心资产：

```text
行为原则 / 长期规则        → agent.md
具体能力不足               → skills/
缺少事实 / 领域知识         → knowledge/
复杂方法不稳定、需要结构化   → workflows/
```

因此 Self-Evolution 不应该把所有规则塞进 `agent.md`。`agent.md` 只保留触发意识、核心边界和入口；具体进化方法由 `self-improve` Skill 负责。

V1：

```text
发现长期能力缺口
  ↓
self-improve
  ↓
Analyze → Plan → Human Approve
  ↓
Apply → Verify → Git Commit
  ↓
继续原始任务
```

## 8. 通用 Agent 模板

不同 Agent 可以共享相同的结构，只替换 Identity 和 Capability Map 内容：

```text
# Agent

## Identity
我是谁、负责什么。

## Principles
少量、长期、跨任务有效的行为原则。

## Capability Map
当前重要 Skill、Knowledge、Workflow 的名称 + 一句话用途。

## Self-Evolution
什么时候考虑进化，以及人类批准和修改边界。

## Completion Check
验证结果，并检查是否产生值得沉淀的长期能力。

## Reply Style
少量长期的输出原则。
```

## 9. 质量标准

一个好的 `agent.md` 应满足：

- 新 Agent 拿到后能理解“我是谁、我要做什么”。
- 能看到当前重要能力，而不需要读取所有资产才能建立基本认知。
- 能根据任务找到候选 Skill / Knowledge / Workflow。
- 不复制具体能力的完整说明。
- 不包含大量实现细节、异常处理和历史记录。
- 能力变化时可以局部更新，不需要重写整个 Agent 提示词。
- 对不同领域 Agent 仍然适用。

建议保持在**几十行到约百行**；超过这个范围时，优先检查是否有内容应该下沉到 Skill / Knowledge / Workflow。

## 10. 最终模型

```text
agent.md
  = Constitution + Capability Map
  “我是谁、怎么做决定、我有什么”

Skill / Knowledge
  = Capability + Reference
  “我会什么、我知道什么”

Workflow
  = Execution Program
  “复杂事情怎么稳定完成”
```

最终目标不是让 Agent 在 `agent.md` 中“记住一切”，而是让它拥有一张**足够准确、足够简洁、可以导航到完整能力的地图**。

---
name: diagnose
version: 3.1.0
category: meta
description: 先稳定复现问题，再根据真实证据定位能力缺口与根因，最后决定 repair / re_plan / inconclusive。
---

# Diagnose

不要从失败直接跳到修改。先证明“发生了什么”，再判断“为什么发生”，最后决定下一步。

```text
Failure / Feedback
 ↓
Reproduce（稳定复现，区分偶发与能力缺陷）
 ↓
Observed vs Expected
 ↓
Evidence
 ↓
Capability Gap
 ↓
Root-cause Hypothesis
 ↓
Alternative Hypotheses
 ↓
Minimal Repair Layer
 ↓
Decision（repair / re_plan / inconclusive）
```

## 复现

优先复用原始输入、参数和环境重放失败任务；记录实际输出、错误和条件差异。

**先读现场，再决定要不要重跑**：一轮的执行轨迹已经落盘（`sessions/traces/<sessionId>.<executionId>.jsonl`，读法见 Skill `trace-forensics`），直接给出「调了哪些工具、哪个失败了、重试了几次、怎么结束的」。有 trace 就用它取证，**不要为了“复现一下”把同一串命令重跑一遍**——那既费一轮，又可能改掉现场。

- 不修改 Agent 资产即可完成。
- 无法稳定复现时标记 `not_reproduced` / `inconclusive`；把错误消息直接当根因、或把偶发故障当能力缺陷，都不允许。

## 根因分类

- Goal：目标或成功标准不清
- Knowledge：缺知识、过期、冲突或错误
- Skill：方法不足或执行方法错误
- Workflow：步骤、顺序、分支、重试或状态设计错误
- Gate：验收规则错误、过严或证据不足
- Runtime：模型、工具、会话或执行能力异常
- Environment：依赖、权限、网络或文件系统问题

## 决策

根据证据选择下一步，不得为了让流程继续而强行选 `repair`：

- **repair**：当前目标和方向仍成立、根因已定位、可在当前范围内修复
- **re_plan**：关键假设被否定、根因表明需要不同的资产组合、继续修补无法达标
- **inconclusive**：证据不足以区分候选根因，或环境本身不稳定

## 规则

1. 每个结论必须有证据；猜测只能标记为 hypothesis。
2. 明确 **Observed / Expected / Gap / Root Cause / Evidence**。
3. 至少考虑一个合理的替代根因；若无法区分，提出最小验证实验。
4. 优先选择能解释现象的最小修复层，避免扩大修改范围。
5. 不因为“修改后可能有效”就认定根因成立。
6. 对 Evolution，根因诊断必须服务于可验证的改进假设，而不是为了生成更多修改。
7. `status: supported` 只有在 observed、expected、gap、root_cause、evidence 均非空时才允许；证据不足必须返回 `uncertain`。
8. `inconclusive` 不得升级为成功，也不得用作继续修改的借口。
9. 必须输出结构化对象；不要只输出自然语言结论。

## 入口模式（作为 `self-maintain` 第一步被调用时）

平台调本 Skill 跑 `self-maintain` 的第一步时，**只做分诊**，把结果落盘成 `intake.yaml`，然后停——方案、修改、验证、提交由流程自己的步骤执行，不在这一步抢着干。

分诊要回答的是「这是哪种活」，不是直接开修（判据一句话：本轮写不出「改前 / 改后同尺对比」，才在这里；写得出的——包括学做法——归 `self-evolve`）：

```yaml
# intake.yaml —— 缺一栏这一步就不过（判据 criteria/maintain_intake.yaml）
kind: create | learn | repair
# create 现在被什么挡住（要建的能力/资产）；learn 补的是哪份资料事实；repair 改前必然复现
baseline:
evidence:      # 每条带出处：文件:行号 / 命令输出 / commit / 外部来源链接
claim:         # 恰好一条：这轮做完之后，什么可观测的东西会不一样
not_measurable:   # 为什么这轮写不出改前/改后同尺对比（写得出就该走 self-evolve）
decided_against:  # 为什么不是另外两种（类型判错，整条流程白跑）
```

三种类型的取证方式不同、产出相同：

```text
repair  复现失败（命令+输出），定位到具体位置，写清「改前必现」
learn   找到可追溯的外部来源，并写清它与本 Agent 现有资产的差别（而不是重复它）；只补资料事实，
        学「做法」、要证明「学完能做对」的，归 self-evolve
create  写清验收标准与影响面：会碰到哪些现有行为，怎么验证新能力真的在
```

分类拿不准就标 `uncertain` 并在 `decided_against` 里写清还差什么证据——**不要**为了能往下走而随便挑一种。

## Output

```yaml
status: supported | uncertain
reproduction: reproduced | not_reproduced | inconclusive
observed: ...
expected: ...
gap: ...
root_cause: ...
evidence: [...]
alternatives: [...]
verification_experiment: ...
repair_layer: goal | knowledge | skill | workflow | gate | runtime | environment
decision: repair | re_plan | inconclusive
decision_reason: ...
```
